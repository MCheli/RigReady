import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  screen,
  session,
  shell,
  Tray,
} from 'electron';
import path from 'node:path';
import { z } from 'zod';
// The brand mark (assets/brand, rendered by `pnpm run icons`): the .ico carries every size
// Windows draws, so the window, the tray, a shortcut and the Jump List all show the same
// mark in a development run as in the installed app, where it is also the exe's icon.
import appIconPath from '../../assets/icon.ico?asset';
// The tray's mark at 32 px, which the status badge is painted onto.
import trayBadgeBasePath from '../../assets/tray-32.png?asset';
import {
  parseCommandLine,
  ParsedCommandLineSchema,
  type ParsedCommandLine,
} from '../core/commandLine';
import { startupNotices } from '../core/dataHealth';
import { MAKE_READY_HOTKEY } from '../core/hotkeys';
import { bind } from '../core/feature';
import type { Logger } from '../core/logger';
import { isWithin } from '../core/paths';
import type { FileStore, Ports } from '../core/ports';
import { err, ok } from '../core/result';
import { panelPlaces, withPanelPlace } from '../core/windowPlace';
import {
  APP_USER_MODEL_ID,
  ElectronAppWindow,
  ElectronClipboard,
  ElectronDialogs,
  ElectronHotkeys,
  ElectronLoginItem,
  ElectronNotifications,
  ElectronOverlays,
  ElectronRender,
  ElectronSecrets,
  ElectronShortcuts,
  ElectronTaskbar,
  HIDDEN_ARG,
} from '../platform/electron';
import { ElectronUpdateFeed } from '../platform/electron/updater';
import { applyLiveMutations, startScenario, type FakePorts } from '../platform/fake';
import { pngSize } from '../platform/fake/png';
import { MutationSchema } from '../platform/fake/scenario';
import { LoopbackHttp, systemClock } from '../platform/node';
import { createWindowsPorts } from '../platform/windows';
import { trimWorkingSets } from '../platform/windows/memory';
import { appContract, type CommandRun } from '../shared/appContract';
import { eventName } from '../shared/channels';
import type { Envelope } from '../shared/ipc';
import { appMenu } from './appMenu';
import { discoverFeatures, wireFeatures } from './bootstrap';
import { MCP_BRIDGE_ARG, runMcpBridge } from './mcpBridge';
import { runDiagnose } from './diagnose';
import { unsupportedPlatformMessage } from './platformGuard';
import { CommandRunner } from './rigCommand';
import {
  TaskbarActivity,
  TaskbarTold,
  jumpTasks,
  taskbarOverlay,
  taskbarTooltip,
  thumbButtons,
} from './taskbarModel';
import { TrayMemoryTrimmer } from './trayMemory';
import {
  installProcessErrorHooks,
  logReportedErrors,
  reportStartFailure,
  watchWindow,
} from './errorHooks';
import { startLogging } from './logging';
import {
  paintBadge,
  statusFromFlyResponse,
  TONE_RGB,
  trayClick,
  trayMenu,
  trayStatusLine,
  trayTone,
  trayTooltip,
  type TrayMenuItem,
  type TrayStatus,
  type TrayWindowState,
  virtualControllerFrom,
} from './trayModel';

/**
 * Electron bootstrap. Thin: pick the platform (real machine or scenario), wire the
 * features, open the window, keep the tray.
 */

const projectRoot = app.isPackaged ? process.resourcesPath : app.getAppPath();
const resourcesPath = app.isPackaged ? process.resourcesPath : undefined;
let mainWindow: BrowserWindow | undefined;
// Module-level so the tray icon is not garbage collected.
let tray: Tray | undefined;
let quitting = false;
// Exists before the data root is known; what is logged until then is written once the file opens.
const logging = startLogging(systemClock);

/** Loads the renderer in a window, on a route when given (the main window starts at the root). */
function loadApp(window: BrowserWindow, route?: string): void {
  const devUrl = process.env['ELECTRON_RENDERER_URL'];
  if (!app.isPackaged && devUrl) void window.loadURL(route ? `${devUrl}#${route}` : devUrl);
  else {
    void window.loadFile(
      path.join(__dirname, '../renderer/index.html'),
      route ? { hash: route } : undefined
    );
  }
}

/**
 * Where the user left each panel, in <data root>/panels.json beside window.json. Known
 * once the platform is up; until then, and when the file cannot be read, panels open at
 * the size their feature asks for.
 */
let panelPlaceFile: { files: FileStore; file: string } | undefined;
/** One write at a time: each reads the file, sets one panel's place and writes it back. */
let panelPlaceWrites: Promise<void> = Promise.resolve();

async function readPanelPlaces(): Promise<string | undefined> {
  if (!panelPlaceFile) return undefined;
  const text = await panelPlaceFile.files.readText(panelPlaceFile.file);
  return text.ok ? text.value : undefined;
}

/**
 * What RigReady draws over everything else: the labels of "Identify", and the overlay
 * panels, see-through windows of the app that stay over a game.
 */
const overlays = new ElectronOverlays({
  preload: path.join(__dirname, '../preload/index.js'),
  load: loadApp,
});

/** The app's own windows: the main one, and small panels a feature opens (quick-look sheets). */
const appWindow = new ElectronAppWindow(() => mainWindow, {
  preload: path.join(__dirname, '../preload/index.js'),
  load: loadApp,
  icon: appIconPath,
  places: {
    read: async (id) => panelPlaces(await readPanelPlaces())[id],
    write: (id, place) => {
      const kept = panelPlaceFile;
      if (!kept) return;
      panelPlaceWrites = panelPlaceWrites.then(async () => {
        // Inside the data root, so this is a plain write with no journal entry.
        const written = await kept.files.write(
          kept.file,
          withPanelPlace(await readPanelPlaces(), id, place),
          { reason: 'Window position' }
        );
        if (!written.ok) {
          logging.log.warn(`Where the "${id}" window was left could not be stored`, written.error);
        }
      });
    },
  },
});

/** The real taskbar button, kept here so it can follow the main window once there is one. */
let realTaskbar: ElectronTaskbar | undefined;

function argValue(flag: string): string | undefined {
  const index = process.argv.indexOf(flag);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

interface Platform {
  ports: Ports;
  scenario?: string;
  /** Present in scenario runs: the fake machine, for live mutations. */
  fake?: FakePorts;
}

async function createPlatform(): Promise<Platform> {
  const scenarioFile = process.env['RIGREADY_SCENARIO'];
  if (!scenarioFile) {
    return {
      ports: createWindowsPorts({
        log: logging.log,
        projectRoot,
        ...(resourcesPath ? { resourcesPath } : {}),
        app: (dataRoot) => {
          const shortcuts = new ElectronShortcuts(dataRoot, appIconPath);
          realTaskbar = new ElectronTaskbar(
            () => mainWindow,
            () => shortcuts.self()
          );
          return {
            secrets: new ElectronSecrets(dataRoot),
            dialogs: new ElectronDialogs(() => mainWindow),
            render: new ElectronRender(dataRoot),
            notifications: new ElectronNotifications(),
            clipboard: new ElectronClipboard(),
            loginItem: new ElectronLoginItem(),
            overlays,
            window: appWindow,
            updates: new ElectronUpdateFeed(logging.log.child('updater')),
            shortcuts,
            taskbar: realTaskbar,
            hotkeys: new ElectronHotkeys(),
          };
        },
      }),
    };
  }
  // Scenario runs never use the real profile: without RIGREADY_HOME they get a temp folder.
  const started = await startScenario(scenarioFile, process.env, app.getPath('temp'));
  const fake = started.ports;
  // The fake update feed never touches the network; it reports this build's version.
  fake.updates.version = app.getVersion();
  const dataRoot = fake.folders.dataRoot();
  // Encryption and HTML rendering do not depend on the rig, so scenario runs use the real
  // ones (inside the temp data root). Everything that describes or changes the machine is fake.
  const ports: Ports = {
    ...fake,
    secrets: new ElectronSecrets(dataRoot),
    render: new ElectronRender(dataRoot),
    // A test that started its own server on this PC (a fake local AI server) reaches it.
    ...(process.env['RIGREADY_SCENARIO_LOOPBACK'] === '1'
      ? { http: new LoopbackHttp(fake.http) }
      : {}),
    // An overlay panel is one of RigReady's own windows too: a scenario run shows the real
    // one, so a test can look at it. The labels of "Identify" are only recorded.
    overlays: {
      showLabels: (labels, durationMs) => fake.overlays.showLabels(labels, durationMs),
      showPanel: (panel) => overlays.showPanel(panel),
      panelPlace: (id) => overlays.panelPlace(id),
      hidePanel: (id) => overlays.hidePanel(id),
    },
    // Panels are RigReady's own windows, not the machine: a scenario run opens real ones.
    window: {
      showOn: (areas) => fake.window.showOn(areas),
      openPanel: (panel) => appWindow.openPanel(panel),
      // An install link would reach a real assistant on this PC: a scenario run only records it.
      openLink: (url) => fake.window.openLink(url),
    },
  };
  return { ports, scenario: started.description, fake };
}

const WindowStateSchema = z.object({
  x: z.number().int().optional(),
  y: z.number().int().optional(),
  width: z.number().int().min(960),
  height: z.number().int().min(640),
  maximized: z.boolean().default(false),
});
type WindowState = z.infer<typeof WindowStateSchema>;

async function readWindowState(files: FileStore, file: string): Promise<WindowState> {
  const fallback: WindowState = { width: 1280, height: 860, maximized: false };
  try {
    const text = await files.readText(file);
    if (!text.ok) return fallback;
    const state = WindowStateSchema.parse(JSON.parse(text.value));
    if (state.x === undefined || state.y === undefined) return state;
    // Only reuse a position that is still on a connected screen.
    const visible = screen.getAllDisplays().some((display) => {
      const area = display.workArea;
      return (
        state.x! + 80 < area.x + area.width &&
        state.x! + state.width - 80 > area.x &&
        state.y! >= area.y - 10 &&
        state.y! + 40 < area.y + area.height
      );
    });
    return visible
      ? state
      : { width: state.width, height: state.height, maximized: state.maximized };
  } catch {
    // A damaged window.json: the window opens at its default size and the file is rewritten on the next move.
    return fallback;
  }
}

function createWindow(
  state: WindowState,
  files: FileStore,
  stateFile: string,
  show: boolean
): BrowserWindow {
  const window = new BrowserWindow({
    width: state.width,
    height: state.height,
    ...(state.x !== undefined && state.y !== undefined ? { x: state.x, y: state.y } : {}),
    minWidth: 960,
    minHeight: 640,
    backgroundColor: '#0f1317',
    show: false,
    autoHideMenuBar: true,
    title: 'RigReady',
    icon: appIconPath,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (state.maximized) window.maximize();
  window.once('ready-to-show', () => {
    windowDrawn = true;
    if (show) window.show();
  });
  // Links never open inside the app window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());

  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  const save = (): void => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (window.isDestroyed() || window.isMinimized()) return;
      const bounds = window.getNormalBounds();
      const next: WindowState = { ...bounds, maximized: window.isMaximized() };
      // Inside the data root, so this is a plain write with no journal entry.
      void files.write(stateFile, JSON.stringify(next, null, 2), { reason: 'Window position' });
    }, 400);
  };
  window.on('resize', save);
  window.on('move', save);
  window.on('maximize', save);
  window.on('unmaximize', save);

  loadApp(window);
  return window;
}

/** False until the window has drawn its first frame: showing it earlier shows an empty one. */
let windowDrawn = false;

function showWindow(): void {
  if (!mainWindow) return;
  if (!windowDrawn) {
    const window = mainWindow;
    window.once('ready-to-show', () => {
      if (!window.isDestroyed()) showWindow();
    });
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** What this start was asked to do (--launch, --make-ready, --setup), read before anything else. */
const startCommand = parseCommandLine(process.argv);
/** What a second start sends along with the single-instance lock (requestSingleInstanceLock). */
const HandedOverSchema = z.object({ command: ParsedCommandLineSchema });
/** What a second start handed over before this one had finished starting. */
let handedOver: ParsedCommandLine | undefined;
/** Set once the features are wired: runs what a start asks for. */
let runCommand: ((parsed: ParsedCommandLine) => void) | undefined;

/** A second start (a desktop shortcut, a Jump List task) while RigReady is already running. */
function onSecondInstance(argv: string[], handed: unknown): void {
  // The second start read its own arguments and sent what it found: Chromium may reorder
  // the raw ones it passes along, which would part a flag from its setup. Any process of
  // this user can send such a message, so it is checked before it is acted on.
  const sent = HandedOverSchema.safeParse(handed);
  const parsed = sent.success ? sent.data.command : parseCommandLine(argv);
  if (parsed.kind === 'none') showWindow();
  else if (runCommand) runCommand(parsed);
  else handedOver = parsed;
}

async function start(): Promise<void> {
  const diagnoseFile = argValue('--diagnose');
  if (diagnoseFile) {
    // Headless: enumerate the real machine, write JSON, exit. Used by support and the packaged smoke test.
    const code = await runDiagnose(path.resolve(diagnoseFile), {
      projectRoot,
      ...(resourcesPath ? { resourcesPath } : {}),
    });
    app.exit(code);
    return;
  }

  app.setAppUserModelId(APP_USER_MODEL_ID);
  // No page of RigReady asks for what a web page may ask for (the camera, the location,
  // notifications from the page, the clipboard through the page): every such request is
  // refused, whichever window asks. Without a handler Electron would grant them all.
  session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) =>
    callback(false)
  );
  session.defaultSession.setPermissionCheckHandler(() => false);
  // RigReady's own keys in place of Electron's menu, and no menu bar in any window (appMenu.ts).
  Menu.setApplicationMenu(Menu.buildFromTemplate(appMenu(app.isPackaged)));
  app.on('browser-window-created', (_event, window) => {
    // Windows are made with the bar hidden; this stops Alt from bringing it up.
    window.setAutoHideMenuBar(false);
    window.setMenuBarVisibility(false);
  });
  const { ports, scenario, fake } = await createPlatform();
  const dataRoot = ports.folders.dataRoot();
  panelPlaceFile = { files: ports.files, file: path.join(dataRoot, 'panels.json') };
  logging.open(dataRoot, [ports.folders.home()]);
  const log: Logger = logging.log;
  logReportedErrors(log);
  log.info(`RigReady ${app.getVersion()} starting`, { scenario: scenario ?? null, dataRoot });

  const send = (channel: string, payload: unknown): void => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, payload);
    for (const panel of appWindow.panels()) panel.webContents.send(channel, payload);
    for (const panel of overlays.panels()) panel.webContents.send(channel, payload);
    // A command started from outside the window follows the progress the features report.
    commands.onEvent(channel, payload);
    // So does the taskbar button; and a setup made, renamed or deleted changes its Jump List.
    if (activity.event(channel, payload)) refreshTaskbar();
    if (channel === SETUPS_CHANGED) refreshSetups();
    followVirtualController(channel, payload);
  };
  /** The tray follows the virtual controller: what runs, and the profiles to start. */
  function followVirtualController(channel: string, value: unknown): void {
    const vc = virtualControllerFrom(channel, value);
    if (!vc) return;
    trayStatus = { ...trayStatus, virtualController: vc };
    refreshTray();
  }
  /**
   * Where a command has got to is told to the main window only: the small extra windows a
   * feature opens (a cheat sheet on the second monitor) show their own thing.
   */
  const COMMAND_EVENT = eventName(appContract.feature, 'command');
  let commandEndedAt = 0;
  const tellCommand = (run: CommandRun): void => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(COMMAND_EVENT, run);
  };
  /** What is running right now, for the progress bar in the taskbar button. */
  const activity = new TaskbarActivity();
  const SETUPS_CHANGED = eventName('fly', 'profilesChanged');
  // Commands: --launch, --make-ready, --setup (a shortcut, a Jump List task, a second start).
  // What it works with is defined further down; nothing here runs before that.
  const commands = new CommandRunner({
    call: (channel, input) => call(channel, input),
    publish: (run) => {
      if (run.outcome) commandEndedAt = Date.now();
      tellCommand(run);
    },
    showWindow,
    flyChanged: () => flyChanged(),
    busy: () => trayBusy || activity.busy(),
    working: (on) => {
      trayBusy = on;
      refreshTray();
    },
  });
  const machineChanged = (reason: string): void =>
    send(eventName(appContract.feature, 'machineChanged'), { reason });

  // A device was plugged in or removed: every screen that shows machine state refreshes.
  let deviceTimer: ReturnType<typeof setTimeout> | undefined;
  ports.devices.subscribe(() => {
    clearTimeout(deviceTimer);
    deviceTimer = setTimeout(() => machineChanged('devices'), 400);
  });

  const wiring = wireFeatures({
    features: discoverFeatures(),
    ports,
    log,
    send,
    // What acts for the user from outside the window (the MCP server) goes the way the tray
    // does, so the taskbar and the tray follow it. Used only after `call` exists (start below).
    invoke: (channel, input) => call(channel, input),
  });
  const { settings } = wiring.context;

  const notices: string[] = [];
  const loaded = await settings.get();
  const current = loaded.ok ? loaded.value : undefined;
  if (!loaded.ok) notices.push(`${loaded.error.message} ${loaded.error.detail ?? ''}`.trim());
  const settingsNotice = settings.takeNotice();
  if (settingsNotice) {
    notices.push(settingsNotice);
    log.warn(settingsNotice);
  }
  await logging.follow(settings);
  notices.push(...(await startupNotices({ ...wiring.context, log })));
  if (current) {
    const pruned = await ports.files.prune({
      days: current.retention.autoBackupDays,
      groups: current.retention.autoBackupGroups,
    });
    if (pruned.ok && pruned.value.removedGroups > 0) {
      log.info('removed old automatic backups', pruned.value);
    } else if (!pruned.ok) {
      log.warn('could not prune automatic backups', pruned.error);
    }
  }

  const appBinding = bind(appContract, {
    info: async () =>
      ok({
        version: app.getVersion(),
        dataRoot,
        features: wiring.features.map((f) => f.id),
        notices,
        ...(scenario ? { scenario } : {}),
      }),
    cancelCommand: async () => ok({ cancelled: commands.cancel() }),
    scenario: async ({ mutations, input, change, render, labels }) => {
      if (!fake) return err('scenario.off', 'This only works in a scenario run.');
      const parsed = z.array(MutationSchema).safeParse(mutations);
      if (!parsed.success) {
        return err('scenario.invalid', 'Invalid mutation.', z.prettifyError(parsed.error));
      }
      try {
        await applyLiveMutations(fake, parsed.data);
      } catch (e) {
        return err('scenario.mutation', e instanceof Error ? e.message : String(e));
      }
      if (input.length > 0) fake.input.emit(input);
      if (change) {
        const group = ports.files.beginGroup(change.reason);
        for (const file of change.files) {
          const target = path.resolve(ports.folders.home(), file.path);
          if (!isWithin(ports.folders.home(), target)) {
            return err('scenario.invalid', 'A changed file must be inside the fake user folder.');
          }
          const written = await ports.files.write(target, file.content, {
            reason: change.reason,
            group,
          });
          if (!written.ok) return written;
        }
      }
      if (labels) {
        // Scenario runs only record the labels a feature asks for; this shows real ones.
        const shown = await overlays.showLabels(
          labels.items.map(({ caption, ...label }) => ({
            ...label,
            ...(caption ? { caption } : {}),
          })),
          labels.durationMs
        );
        if (!shown.ok) return shown;
      }
      if (parsed.data.length > 0 || change) machineChanged('scenario');
      if (!render) return ok({ applied: parsed.data.length });
      const png = await ports.render.png(render.html, render);
      if (!png.ok) return png;
      const pdf = await ports.render.pdf(render.html);
      if (!pdf.ok) return pdf;
      const size = pngSize(png.value) ?? { width: 0, height: 0 };
      return ok({
        applied: parsed.data.length,
        render: {
          pngBytes: png.value.length,
          pngWidth: size.width,
          pngHeight: size.height,
          pdfBytes: pdf.value.length,
          pdfHeader: new TextDecoder().decode(pdf.value.subarray(0, 5)),
        },
      });
    },
  });
  const appWiring = wireFeatures({
    features: [{ id: 'app', setup: () => [appBinding] }],
    ports,
    log,
    send,
  });

  // ---- tray ----
  let trayStatus: TrayStatus = {};
  let trayBusy = false;
  /** Calls after which the list of setups, or which one was used last, may be different. */
  const SETUP_CHANGERS = new Set([
    'fly:check',
    'profiles:create',
    'profiles:save',
    'profiles:remove',
    'profiles:clone',
    'profiles:use',
    'sharing:import',
  ]);
  const handlers = new Map([...wiring.handlers, ...appWiring.handlers]);
  const call = async (channel: string, input?: unknown): Promise<Envelope> => {
    const handler = handlers.get(channel);
    if (!handler) return err('ipc.unknown', `Unknown channel ${channel}.`);
    // Make ready, Launch, Stand down and checks show on the taskbar button, whoever asked.
    if (activity.began(channel, input)) refreshTaskbar();
    let envelope: Envelope;
    try {
      envelope = await handler(input);
    } finally {
      if (activity.ended(channel, input)) refreshTaskbar();
    }
    // The quiet re-check the Play screen makes every few seconds changes neither.
    const quiet = (input as { remember?: unknown } | undefined)?.remember === false;
    if (envelope.ok && SETUP_CHANGERS.has(channel) && !quiet) refreshSetups();
    if (envelope.ok) {
      followVirtualController(channel, envelope.value);
      const next = statusFromFlyResponse(channel, envelope.value, trayStatus);
      if (next) {
        trayStatus = next;
        refreshTray();
      }
      // After a launch the window gets out of the way, when the user wants that.
      if (channel === 'fly:launch') {
        const value = envelope.value as {
          outcome?: string;
          minimize?: boolean;
          starting?: { title: string; body: string };
        };
        if (value.outcome === 'launched' && value.minimize && mainWindow) {
          // A game can take most of a minute to show anything. The window that goes away
          // now leaves a line behind, so the empty screen does not read as a failure. A
          // launch from the tray says its own piece, and a window nobody saw leaves nothing.
          const seen = mainWindow.isVisible() && !mainWindow.isMinimized();
          if (seen && !trayBusy && value.starting) {
            void ports.notifications.notify(value.starting).then((sent) => {
              if (!sent.ok) log.warn('the starting notification could not be shown', sent.error);
            });
          }
          if (tray) mainWindow.hide();
          else mainWindow.minimize();
        }
      }
    }
    return envelope;
  };

  const quit = (): void => {
    quitting = true;
    app.quit();
  };

  /** The Play screen picks up a setup switched or acted on from the tray. */
  const flyChanged = (): void => {
    send(eventName('fly', 'profilesChanged'), { ids: [] });
    machineChanged('tray');
  };

  /**
   * Reads the setups again, a moment after the last thing that may have changed them: the
   * quick switch of the tray and the Jump List follow setups made, renamed, deleted and used.
   */
  let setupsTimer: ReturnType<typeof setTimeout> | undefined;
  function refreshSetups(): void {
    clearTimeout(setupsTimer);
    setupsTimer = setTimeout(() => void call('fly:state'), 250);
  }

  const fromTray = async (
    work: (profileId: string, name: string) => Promise<void>
  ): Promise<void> => {
    if (trayBusy || activity.busy() || !trayStatus.profileId) return;
    trayBusy = true;
    refreshTray();
    try {
      await work(trayStatus.profileId, trayStatus.profileName ?? 'Setup');
    } finally {
      trayBusy = false;
      refreshTray();
      flyChanged();
    }
  };

  const trayActions: Record<string, () => Promise<void> | void> = {
    open: showWindow,
    quit,
    makeReady: () =>
      fromTray(async (profileId, name) => {
        // Tagged, so its fixes are reported one by one and the taskbar button can fill.
        const result = await call('fly:makeReady', { profileId, runId: `tray-${Date.now()}` });
        await ports.notifications.notify(
          result.ok
            ? {
                title: trayStatus.ready ? `${name} is ready` : `${name} is not ready`,
                body: trayStatus.ready
                  ? 'Make ready finished.'
                  : 'Make ready finished, but some checks still fail. Open RigReady for details.',
              }
            : { title: 'Make ready failed', body: result.error.message }
        );
      }),
    launch: () =>
      fromTray(async (profileId, name) => {
        // Never blocked; when the rig is not ready the notification says so.
        const notReady = trayStatus.ready === false;
        const result = await call('fly:launch', { profileId });
        const value = result.ok
          ? (result.value as { outcome: string; message: string })
          : undefined;
        await ports.notifications.notify(
          value?.outcome === 'launched'
            ? {
                title: `${name} launched`,
                body: notReady
                  ? `${value.message}. It was not ready: open RigReady to see what is missing.`
                  : value.message,
              }
            : {
                title: 'Launch did not finish',
                body: value ? value.message : result.ok ? '' : result.error.message,
              }
        );
      }),
    standDown: () =>
      fromTray(async (profileId) => {
        const result = await call('fly:standDown', { profileId });
        await ports.notifications.notify(
          result.ok
            ? { title: 'Stood down', body: (result.value as { headline: string }).headline }
            : { title: 'Stand down failed', body: result.error.message }
        );
      }),
    vcStop: async () => {
      const result = await call('virtual-controller:stop');
      await ports.notifications.notify(
        result.ok
          ? {
              title: 'Virtual controller',
              body: (result.value as { message: string | null }).message ?? 'None was running',
            }
          : { title: 'Virtual controller not stopped', body: result.error.message }
      );
      machineChanged('tray');
    },
  };

  /** A virtual controller started from the tray, without hiding anything. */
  const startFromTray = async (id: string): Promise<void> => {
    const result = await call('virtual-controller:start', { id, hide: false });
    await ports.notifications.notify(
      result.ok
        ? {
            title: 'Virtual controller on',
            body: (result.value as { profileName: string }).profileName,
          }
        : { title: 'Virtual controller not started', body: result.error.message }
    );
    machineChanged('tray');
  };

  const switchFromTray = async (profileId: string): Promise<void> => {
    if (trayBusy || profileId === trayStatus.profileId) return;
    // Checking a setup makes it the one in use, on the Play screen too.
    const checked = await call('fly:check', { profileId });
    // The tray and the Play screen then stay on the setup they showed: the log says why.
    if (!checked.ok) log.warn(`the tray could not switch to ${profileId}`, checked.error);
    await call('fly:state');
    flyChanged();
  };

  const trayImages = new Map<string, Electron.NativeImage>();
  function trayImage(tone: 'ok' | 'warn' | 'bad' | undefined): Electron.NativeImage {
    const key = tone ?? 'none';
    const cached = trayImages.get(key);
    if (cached) return cached;
    // Without a badge, the .ico: Windows takes the entry made for the tray's size. With one,
    // the mark rendered at 32 px, so the badge goes onto the same small-size mark.
    const base = nativeImage.createFromPath(tone ? trayBadgeBasePath : appIconPath);
    let image = base;
    if (tone && !base.isEmpty()) {
      const size = 32;
      const bitmap = base.resize({ width: size, height: size }).toBitmap();
      image = nativeImage.createFromBitmap(Buffer.from(paintBadge(bitmap, size, TONE_RGB[tone])), {
        width: size,
        height: size,
      });
    }
    trayImages.set(key, image);
    return image;
  }

  function trayTemplate(items: TrayMenuItem[]): Electron.MenuItemConstructorOptions[] {
    return items.map((item) => {
      if (item.id === 'separator') return { type: 'separator' as const };
      if (item.submenu) {
        return { label: item.label, enabled: item.enabled, submenu: trayTemplate(item.submenu) };
      }
      if (item.id.startsWith('profile:')) {
        return {
          label: item.label,
          type: 'radio' as const,
          checked: item.checked === true,
          enabled: item.enabled,
          click: () => void switchFromTray(item.id.slice('profile:'.length)),
        };
      }
      if (item.id.startsWith('vc:')) {
        const id = item.id.slice('vc:'.length);
        return { label: item.label, enabled: item.enabled, click: () => void startFromTray(id) };
      }
      return {
        label: item.label,
        enabled: item.enabled,
        click: () => void trayActions[item.id]?.(),
      };
    });
  }

  // ---- taskbar button: Jump List, status badge, tooltip, progress, thumbnail buttons ----
  /** What the taskbar was last told, so it is told again only when something changed. */
  const taskbarTold = new TaskbarTold();
  const taskbarFailures = new Set<string>();
  function tellTaskbar(
    what: string,
    key: string,
    tell: () => ReturnType<Ports['taskbar']['setTooltip']>
  ): void {
    if (!taskbarTold.news(what, key)) return;
    void tell().then((told) => {
      if (told.ok || taskbarFailures.has(`${what} ${told.error.code}`)) return;
      // Said once: a PC without a taskbar to tell stays that way for this run.
      taskbarFailures.add(`${what} ${told.error.code}`);
      log.warn(`taskbar: ${what} was not set`, told.error);
    });
  }
  function refreshTaskbar(): void {
    const tasks = jumpTasks(trayStatus);
    tellTaskbar('the Jump List', JSON.stringify(tasks), () => ports.taskbar.setJumpTasks(tasks));
    // The rest belongs to the button of the window: nothing to tell before the window exists.
    if (!mainWindow) return;
    // The badge is drawn only when it is a different one.
    tellTaskbar(
      'the status badge',
      `${trayTone(trayStatus) ?? ''} ${trayStatusLine(trayStatus)}`,
      () => ports.taskbar.setOverlay(taskbarOverlay(trayStatus))
    );
    const tooltip = taskbarTooltip(trayStatus, trayBusy || activity.busy());
    tellTaskbar('the tooltip', tooltip, () => ports.taskbar.setTooltip(tooltip));
    const progress = activity.progress();
    tellTaskbar('the progress bar', JSON.stringify(progress), () =>
      ports.taskbar.setProgress(progress)
    );
    const buttons = thumbButtons(trayStatus, trayBusy || activity.busy());
    tellTaskbar(
      'the thumbnail buttons',
      JSON.stringify(buttons.map((button) => [button.id, button.tooltip, button.enabled])),
      () => ports.taskbar.setButtons(buttons)
    );
  }
  // A button under the thumbnail does what the same line of the tray menu does.
  ports.taskbar.subscribe((buttonId) => void trayActions[buttonId]?.());

  // The hotkey, when one is chosen in Settings: RigReady comes forward and makes the setup
  // in use ready, exactly as --make-ready would. Without a setup there is only the window.
  ports.hotkeys.subscribe((id) => {
    if (id !== MAKE_READY_HOTKEY) return;
    const setup = trayStatus.profileId;
    if (!setup) showWindow();
    else void commands.run({ action: 'makeReady', setup });
  });

  function refreshTray(): void {
    refreshTaskbar();
    if (!tray) return;
    tray.setToolTip(trayTooltip(trayStatus, trayBusy));
    tray.setImage(trayImage(trayTone(trayStatus)));
    tray.setContextMenu(Menu.buildFromTemplate(trayTemplate(trayMenu(trayStatus, trayBusy))));
  }

  if (fake) {
    // Scenario runs only: lets an end-to-end test read and use the tray like a user would.
    const hooks = globalThis as unknown as Record<string, unknown>;
    // A change to the fake machine, made here rather than through the window's page: the
    // page may be hidden in the tray, loading again, or gone, and the machine is not the page.
    hooks['__rigreadyScenario'] = (input: unknown) => call('app:scenario', input);
    hooks['__rigreadyTray'] = () => ({
      tooltip: trayTooltip(trayStatus, trayBusy),
      tone: trayTone(trayStatus) ?? null,
      menu: trayMenu(trayStatus, trayBusy),
      notifications: fake.notifications.sent,
      // How often a click put the window away, and whether one is about to.
      hides: trayHides,
      hidePending: trayHideTimer !== undefined,
    });
    // A click or a double-click on the tray icon; `inFront` says the window was the one in
    // front (a test cannot rely on which window Windows has in front).
    hooks['__rigreadyTrayIcon'] = (kind: 'click' | 'double-click', inFront?: boolean) =>
      onTrayIcon(kind, inFront === undefined ? {} : { inFront });
    hooks['__rigreadyClipboard'] = () => fake.clipboard.copied;
    // What a command did, and every program the fake machine was asked to start.
    hooks['__rigreadyCommand'] = () => ({
      run: commands.state(),
      started: fake.processes.started.map((target) => target.exe),
    });
    // Every shortcut the fake machine was asked to make.
    hooks['__rigreadyShortcuts'] = () => fake.shortcuts.built;
    // The taskbar button as the fake machine was last told, and a press on one of its buttons.
    hooks['__rigreadyTaskbar'] = () => ({
      jumpTasks: fake.taskbar.jumpTasks,
      jumpListWrites: fake.taskbar.jumpListWrites,
      overlay: fake.taskbar.overlay ? fake.taskbar.overlay.description : null,
      tone: trayTone(trayStatus) ?? null,
      tooltip: fake.taskbar.tooltip,
      progress: fake.taskbar.progress,
      progressSeen: fake.taskbar.progressSeen,
      buttons: fake.taskbar.buttons.map(({ id, tooltip, enabled }) => ({ id, tooltip, enabled })),
    });
    hooks['__rigreadyTaskbarPress'] = (buttonId: string) => fake.taskbar.press(buttonId);
    // The hotkeys Windows has for RigReady, another program taking one, and a press.
    hooks['__rigreadyHotkeys'] = () => Object.fromEntries(fake.hotkeys.active);
    hooks['__rigreadyHotkeyTaken'] = (accelerator: string) => fake.hotkeys.taken.add(accelerator);
    hooks['__rigreadyHotkeyPress'] = (id: string) => fake.hotkeys.press(id);
    // The pictures it was handed, as PNG files a person can look at.
    hooks['__rigreadyTaskbarPictures'] = () => {
      const png = (image: { width: number; height: number; pixels: Uint8Array }): string =>
        nativeImage
          .createFromBitmap(Buffer.from(image.pixels), { width: image.width, height: image.height })
          .toPNG()
          .toString('base64');
      return {
        overlay: fake.taskbar.overlay ? png(fake.taskbar.overlay.icon) : null,
        buttons: Object.fromEntries(fake.taskbar.buttons.map((b) => [b.id, png(b.icon)])),
      };
    };
    hooks['__rigreadyTrayClick'] = async (id: string) => {
      if (id.startsWith('profile:')) await switchFromTray(id.slice('profile:'.length));
      else if (id.startsWith('vc:')) await startFromTray(id.slice('vc:'.length));
      else await trayActions[id]?.();
    };
  }

  for (const channel of handlers.keys()) {
    ipcMain.handle(channel, (_event, rawInput: unknown) => call(channel, rawInput));
  }
  log.info(
    `features: ${wiring.features.map((f) => f.id).join(', ')}; ${wiring.handlers.size} channels`
  );

  // ---- the tray icon itself: a double-click opens RigReady, one click does the sensible thing ----
  /** When the window last stopped being the one in front (a click on the tray takes that away first). */
  let lastInFront = 0;
  let trayHides = 0;
  let trayHideTimer: ReturnType<typeof setTimeout> | undefined;
  /** Longer than the gap between the two clicks of a double-click. */
  const DOUBLE_CLICK_MS = 350;
  const windowState = (): TrayWindowState => ({
    visible: mainWindow?.isVisible() ?? false,
    minimized: mainWindow?.isMinimized() ?? false,
    inFront: (mainWindow?.isFocused() ?? false) || Date.now() - lastInFront < 300,
  });
  function onTrayIcon(kind: 'click' | 'double-click', known: Partial<TrayWindowState> = {}): void {
    clearTimeout(trayHideTimer);
    trayHideTimer = undefined;
    if (trayClick(kind, { ...windowState(), ...known }) === 'show') {
      showWindow();
      return;
    }
    // Putting it away waits a moment: the first click of a double-click must not make it blink.
    trayHideTimer = setTimeout(() => {
      trayHideTimer = undefined;
      trayHides++;
      mainWindow?.hide();
    }, DOUBLE_CLICK_MS);
  }

  try {
    tray = new Tray(nativeImage.createFromPath(appIconPath));
    tray.on('click', () => onTrayIcon('click'));
    tray.on('double-click', () => onTrayIcon('double-click'));
    refreshTray();
    // Fill in the setup name before the window has asked for it (started hidden at login).
    void call('fly:state');
    void call('virtual-controller:running');
  } catch (e) {
    log.error('could not create the tray icon', e);
  }

  const stateFile = path.join(dataRoot, 'window.json');
  // A start that was asked to do something is never a hidden one: what it does is shown.
  const startHidden =
    process.argv.includes(HIDDEN_ARG) && tray !== undefined && startCommand.kind === 'none';
  mainWindow = createWindow(
    await readWindowState(ports.files, stateFile),
    ports.files,
    stateFile,
    !startHidden
  );
  watchWindow(mainWindow, log);
  // The window has a taskbar button from when it is shown: what the button should say is
  // decided now, and handed over each time Windows makes the button.
  realTaskbar?.watch(mainWindow, (results) => {
    const failed = results.filter((result) => !result.ok);
    if (failed.length === 0) {
      log.info('Windows made the taskbar button: its badge, tooltip, progress and buttons are set');
    } else {
      log.warn(
        'Windows made the taskbar button, but did not take everything',
        failed.map((result) => (result.ok ? null : result.error))
      );
    }
  });
  refreshTaskbar();
  mainWindow.on('close', (event) => {
    if (quitting || !tray) return;
    // Decided from the cached settings: the close event cannot wait for a file read.
    void settings.get().then((now) => {
      if (now.ok && !now.value.minimizeToTray) quit();
    });
    event.preventDefault();
    mainWindow?.hide();
  });
  mainWindow.on('closed', () => {
    mainWindow = undefined;
    // An overlay over a game never outlives the app: without this it would keep it running.
    overlays.closePanels();
  });
  // A command of this start may have begun, or even ended, before the window could be told:
  // it is told once its page is there (and again when a page that crashed was loaded anew).
  // One that stopped stays worth telling; one that went well only for a short while.
  mainWindow.webContents.on('did-finish-load', () => {
    const run = commands.state();
    if (!run) return;
    const justEnded = Date.now() - commandEndedAt < 20_000;
    if (!run.outcome || run.outcome === 'stopped' || justEnded) tellCommand(run);
  });
  mainWindow.on('blur', () => (lastInFront = Date.now()));

  // In the tray with the window hidden, memory RigReady is not using goes back to Windows.
  const trimmer = new TrayMemoryTrimmer(() => {
    const trimmed = trimWorkingSets(app.getAppMetrics().map((metric) => metric.pid));
    log.debug(`in the tray: handed unused memory of ${trimmed} processes back to Windows`);
  });
  mainWindow.on('hide', () => trimmer.onHidden());
  mainWindow.on('show', () => trimmer.onShown());
  if (startHidden) trimmer.onHidden();

  runCommand = (parsed) => {
    void commands.handle(parsed).then((run) => {
      if (run)
        log.info(`command ${run.action} "${run.asked}": ${run.outcome ?? run.phase}`, run.reasons);
    });
  };
  runCommand(startCommand.kind === 'none' && handedOver ? handedOver : startCommand);
  handedOver = undefined;

  // Everything is wired and calls can be taken: features that wait for that start now.
  for (const feature of wiring.features) {
    void Promise.resolve()
      .then(() => feature.start?.())
      .catch((e: unknown) => log.error(`start ${feature.id}`, e));
  }

  app.on('window-all-closed', () => app.quit());
  let disposed = false;
  app.on('before-quit', (event) => {
    quitting = true;
    if (disposed) return;
    event.preventDefault();
    disposed = true;
    // Quitting never waits on the machine: a feature still stuck in a driver call that
    // does not answer (a hung USB enumeration) must not keep RigReady from closing.
    const within = (work: Promise<void> | void, ms: number): Promise<void> =>
      Promise.race([
        Promise.resolve(work),
        new Promise<void>((resolve) => setTimeout(resolve, ms)),
      ]);
    void (async () => {
      for (const feature of wiring.features) {
        try {
          await within(feature.dispose?.(), 2000);
        } catch (e) {
          log.error(`dispose ${feature.id}`, e);
        }
      }
      await within(ports.input.stop(), 3000);
      // No virtual controller outlives RigReady (its helper also ends when RigReady does).
      await within(
        ports.pads.unplug().then(() => undefined),
        2000
      );
      tray?.destroy();
      tray = undefined;
      await logging.flush();
      app.quit();
    })();
  });
}

installProcessErrorHooks();

const bridgeMode = process.argv.includes(MCP_BRIDGE_ARG);

const refusal = unsupportedPlatformMessage(process.platform);
if (refusal) {
  // RigReady reads and changes Windows itself; anywhere else it says so and stops.
  console.error(refusal);
  dialog.showErrorBox('RigReady', refusal);
  app.exit(1);
} else if (bridgeMode) {
  // A stdio client started this to reach the running RigReady: no window, no lock, no tray,
  // and a Chromium profile of its own, so the app's (its safeStorage key, its caches) is
  // never opened by a second process.
  app.setPath('userData', path.join(app.getPath('temp'), 'rigready-mcp-bridge'));
  app.on('window-all-closed', () => undefined);
  void app
    .whenReady()
    .then(() => runMcpBridge())
    .then(() => app.exit(0))
    .catch((error: unknown) => {
      process.stderr.write(`rigready bridge: ${String(error)}
`);
      app.exit(1);
    });
} else if (!app.requestSingleInstanceLock({ command: startCommand }) && !argValue('--diagnose')) {
  // RigReady is already running: it was handed what this start asked for, and does it.
  app.quit();
} else {
  app.on('second-instance', (_event, argv, _workingDirectory, handed) =>
    onSecondInstance(argv, handed)
  );
  void app
    .whenReady()
    .then(start)
    .catch((error) => {
      reportStartFailure(error, logging.log);
      void logging.flush().then(() => app.exit(1));
    });
}
