import { homedir as osHomedir, tmpdir } from 'node:os';
import { isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { DEFAULT_CDP_PORT, DEFAULT_WS_PORT } from '@ic/shared';

/** 项目库根目录的来源（docs/music-project.md「本地项目库目录」） */
export type LibraryDirSource = 'cli' | 'env' | 'default';

export interface LibraryDirChoice {
  /** 解析后的绝对路径 */
  dir: string;
  source: LibraryDirSource;
}

/** 目录配置非法：报告错误，不回退到另一个目录 */
export class LibraryDirConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LibraryDirConfigError';
  }
}

/** child 是否等于 parent 或位于其内部 */
export function isPathInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * 解析项目库根目录：`--library-dir` → `IC_LIBRARY_DIR` → `<home>/Incredibox-Producer/library`。
 *
 * 覆盖配置必须是绝对路径，且不能指向仓库、构建产物或系统临时目录；
 * 配置非法时抛错，交给调用方报告，不静默改用默认位置。
 * `allowTempDirs` 只给使用隔离临时目录的测试用。
 */
export function resolveLibraryDir(options: {
  cli?: string | undefined;
  env?: string | undefined;
  rootDir: string;
  home?: string;
  allowTempDirs?: boolean;
}): LibraryDirChoice {
  const home = options.home ?? osHomedir();
  const fromCli = options.cli;
  const fromEnv = options.env;
  const source: LibraryDirSource = fromCli !== undefined ? 'cli' : fromEnv !== undefined ? 'env' : 'default';
  const raw = fromCli ?? fromEnv;
  const candidate = raw ?? join(home, 'Incredibox-Producer', 'library');

  if (raw !== undefined && raw.trim() === '') {
    throw new LibraryDirConfigError(`${flagName(source)} 是空值：项目库目录必须是绝对路径`);
  }
  if (!isAbsolute(candidate)) {
    throw new LibraryDirConfigError(
      `${flagName(source)} 必须是绝对路径（收到 ${JSON.stringify(candidate)}）：Bridge 不回退到其他目录`,
    );
  }
  const dir = normalize(resolve(candidate));

  if (source !== 'default') {
    const blocked: Array<{ dir: string; label: string }> = [
      { dir: options.rootDir, label: '仓库目录' },
      { dir: join(options.rootDir, 'dist'), label: '构建产物目录' },
      { dir: join(options.rootDir, 'packages', 'host', 'dist'), label: 'Host 构建产物目录' },
      ...(options.allowTempDirs ? [] : [{ dir: tmpdir(), label: '系统临时目录' }]),
    ];
    for (const item of blocked) {
      if (isPathInside(dir, normalize(resolve(item.dir)))) {
        throw new LibraryDirConfigError(
          `${flagName(source)} 不能指向${item.label}（${item.dir}）：请选仓库与构建产物之外的独立目录`,
        );
      }
    }
  }

  return { dir, source };
}

function flagName(source: LibraryDirSource): string {
  return source === 'cli' ? '--library-dir' : 'IC_LIBRARY_DIR';
}

export interface BridgeConfig {
  /** Bridge 自己的 HTTP + WebSocket 端口 */
  port: number;
  cdpHost: string;
  cdpPort: number;
  /** guest.bundle.js 绝对路径 */
  bundlePath: string;
  /** host 构建产物目录（生产模式下由 Bridge 直接托管） */
  hostDist: string;
  /** 模拟器页面目录 */
  simDir: string;
  /** 启动时自动拉起一个带调试端口的 Chrome 打开模拟器 */
  launchSim: boolean;
  /** 是否监听 bundle 变化做热注入 */
  watch: boolean;
  chromePath: string | null;
  /** 自动拉起的浏览器是否 headless（e2e 用） */
  headless: boolean;
  /** 文件主库的根目录与来源 */
  library: LibraryDirChoice;
}

function num(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 解析 CLI 参数与环境变量：
 *   --port / IC_WS_PORT            Bridge 端口（默认 9451）
 *   --cdp-port / IC_CDP_PORT       Electron 远程调试端口（默认 9222）
 *   --cdp-host / IC_CDP_HOST       （默认 127.0.0.1）
 *   --bundle                       guest bundle 路径（默认 dist/guest.bundle.js）
 *   --library-dir / IC_LIBRARY_DIR 项目库根目录（绝对路径；默认 <home>/Incredibox-Producer/library）
 *   --launch-sim                   自动拉起 Chrome 打开内置模拟器
 *   --no-watch                     关闭热注入监听
 *   --chrome                       Chrome/Edge 可执行文件路径
 */
export function parseConfig(argv: string[], rootDir: string): BridgeConfig {
  const args = new Map<string, string | true>();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const next = argv[i + 1];
    if (next && !next.startsWith('--')) {
      args.set(key, next);
      i += 1;
    } else {
      args.set(key, true);
    }
  }
  const str = (key: string): string | undefined => {
    const v = args.get(key);
    return typeof v === 'string' ? v : undefined;
  };
  const port = num(str('port') ?? process.env.IC_WS_PORT, DEFAULT_WS_PORT);
  return {
    port,
    cdpHost: str('cdp-host') ?? process.env.IC_CDP_HOST ?? '127.0.0.1',
    cdpPort: num(str('cdp-port') ?? process.env.IC_CDP_PORT, DEFAULT_CDP_PORT),
    bundlePath: str('bundle') ?? `${rootDir}/dist/guest.bundle.js`,
    hostDist: str('host-dist') ?? `${rootDir}/packages/host/dist`,
    simDir: `${rootDir}/sim`,
    launchSim: args.has('launch-sim'),
    watch: !args.has('no-watch'),
    chromePath: str('chrome') ?? process.env.IC_CHROME ?? null,
    headless: args.has('headless'),
    library: resolveLibraryDir({
      cli: str('library-dir'),
      env: process.env.IC_LIBRARY_DIR,
      rootDir,
    }),
  };
}
