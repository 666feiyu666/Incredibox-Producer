/**
 * 开发启动器的地址计算（scripts/dev.mjs 用）。
 *
 * 开发界面通过 Vite 代理访问 Bridge；代理目标必须与本次启动的 Bridge 一致，
 * 否则界面会静默读写另一个库（例如日常 Bridge 占着 9451）。
 * 独立启动 Vite 时仍可用 IC_BRIDGE_URL 指定目标，不受这里影响。
 */

const DEFAULT_WS_PORT = '9451';

/** 由端口得到本机 Bridge 地址（与 server.ts 的监听地址保持一致） */
export function bridgeUrlFor(port) {
  return `http://127.0.0.1:${port}`;
}

/**
 * 解析本次 dev 启动的 Bridge 目标。
 *
 * - 只给端口：用本机该端口的 Bridge。
 * - 显式 IC_BRIDGE_URL 与端口不一致：配置错误，必须由用户决定，
 *   不能静默让界面连到另一个库（返回 error 让启动器直接退出）。
 */
export function resolveDevBridgeTarget(options = {}) {
  const wsPort = options.wsPort ?? process.env.IC_WS_PORT ?? DEFAULT_WS_PORT;
  const explicit = options.bridgeUrl ?? process.env.IC_BRIDGE_URL;
  const target = bridgeUrlFor(wsPort);

  if (!explicit || explicit === '') {
    return { ok: true, wsPort, bridgeUrl: target, explicit: false };
  }

  let normalized;
  try {
    normalized = new URL(explicit).origin;
  } catch {
    return {
      ok: false,
      wsPort,
      bridgeUrl: target,
      explicit: true,
      message: `IC_BRIDGE_URL 不是合法地址：${explicit}`,
    };
  }

  const expected = new URL(target).origin;
  if (normalized !== expected) {
    return {
      ok: false,
      wsPort,
      bridgeUrl: target,
      explicit: true,
      message:
        `IC_BRIDGE_URL=${explicit} 与本次启动的 Bridge（${target}）不一致：` +
        '开发界面会读写另一个项目库。删掉 IC_BRIDGE_URL，或让 IC_WS_PORT 与它指向同一端口。',
    };
  }

  return { ok: true, wsPort, bridgeUrl: expected, explicit: true };
}
