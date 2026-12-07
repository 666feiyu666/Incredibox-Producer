import { describe, expect, it } from 'vitest';

// 启动器是 node 脚本（.mjs），没有类型声明：这里只做行为断言
// @ts-expect-error - 纯 JS 模块
const { resolveDevBridgeTarget, bridgeUrlFor } = (await import('../../../scripts/dev-utils.mjs')) as {
  resolveDevBridgeTarget: (options?: { wsPort?: string; bridgeUrl?: string }) => {
    ok: boolean;
    wsPort: string;
    bridgeUrl: string;
    explicit: boolean;
    message?: string;
  };
  bridgeUrlFor: (port: string) => string;
};

describe('开发启动器的 Bridge 目标', () => {
  it('未设置 IC_BRIDGE_URL 时使用本次启动的端口', () => {
    const target = resolveDevBridgeTarget({ wsPort: '9451', bridgeUrl: '' });
    expect(target.ok).toBe(true);
    expect(target.bridgeUrl).toBe('http://127.0.0.1:9451');
    expect(target.explicit).toBe(false);
  });

  it('显式地址与本次启动端口一致时通过', () => {
    const target = resolveDevBridgeTarget({ wsPort: '9500', bridgeUrl: 'http://127.0.0.1:9500' });
    expect(target.ok).toBe(true);
    expect(target.bridgeUrl).toBe('http://127.0.0.1:9500');
  });

  it('显式地址与本次启动目标冲突时报配置错误（不能静默读写另一个库）', () => {
    const target = resolveDevBridgeTarget({ wsPort: '9500', bridgeUrl: 'http://127.0.0.1:9451' });
    expect(target.ok).toBe(false);
    expect(target.message).toContain('不一致');
  });

  it('非法地址报错', () => {
    const target = resolveDevBridgeTarget({ wsPort: '9500', bridgeUrl: '不是地址' });
    expect(target.ok).toBe(false);
    expect(target.message).toContain('IC_BRIDGE_URL');
  });

  it('Bridge 地址与 server 监听地址保持一致', () => {
    expect(bridgeUrlFor('9451')).toBe('http://127.0.0.1:9451');
  });
});
