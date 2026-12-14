// aicomposer/play.mjs —— 连 Bridge 整曲播放并回报结果
import { WebSocket } from 'ws';

const DEFAULT_URL = 'ws://127.0.0.1:9451/host';

/**
 * 提交 composition:play 到 Bridge，跟踪到自然结束或超时。
 * 返回 { ok, reason, cues, errors, lateCues }；不 throw（连接失败也作为结果返回）。
 */
export function playComposition(composition, options = {}) {
  const url = options.url ?? DEFAULT_URL;
  const cycles = composition.clips.reduce((n, clip) => n + clip.repeat, 0);
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) :
    (cycles + 3) * (composition.timing.referenceDurationSec ?? 10) * 1000 +
    composition.clips.reduce((n, clip) => n + (clip.bonus ? 60000 * clip.repeat : 0), 10000);
  const log = options.log ?? console.log;
  const runId = `aicomposer-${Date.now().toString(36)}`;

  return new Promise((resolve) => {
    const t0 = Date.now();
    const ts = () => ((Date.now() - t0) / 1000).toFixed(1);
    let ws;
    try {
      ws = new WebSocket(url);
    } catch (err) {
      resolve({ ok: false, reason: `无法创建 WebSocket（${url}）：${String(err)}`, cues: 0, errors: 0, lateCues: 0 });
      return;
    }

    let settled = false;
    let cues = 0;
    let errors = 0;
    let lateCues = 0;
    let started = false;
    let lastBar = -1;
    let timer = null;

    const settle = (ok, reason) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (!ok && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'composition:stop', runId }));
      } catch {
        /* ignore */
      }
      try {
        ws.close();
      } catch {
        /* ignore */
      }
      resolve({ ok, reason, cues, errors, lateCues });
    };

    ws.on('open', () => {
      log(`[${ts()}] 已连接 Bridge，提交演奏（${cycles} 圈）`);
      ws.send(JSON.stringify({ type: 'composition:play', runId, composition, mode: 'arrange' }));
    });

    ws.on('message', (data) => {
      if (settled) return;
      let msg;
      try {
        msg = JSON.parse(String(data));
      } catch {
        return;
      }
      if ((msg.type === 'welcome' || msg.type === 'status') && !msg.guest) {
        settle(false, '游戏未连接');
      } else if (msg.type === 'issues' && msg.runId === runId) {
        const errs = msg.issues.filter((i) => i.severity === 'error');
        errors = errs.length;
        log(`[${ts()}] 问题 ${msg.issues.length} 条（阻塞 ${errs.length}）`);
        for (const e of errs.slice(0, 5)) log(`   ✗ ${e.code}：${e.message}`);
        if (errors) settle(false, errs[0].message);
      } else if (msg.type === 'tick') {
        const s = msg.state;
        if (s.cursor?.runId && s.cursor.runId !== runId) return;
        if (!started && s.cursor?.runId !== runId) return;
        if (s.cursor?.runId === runId) options.onTick?.(s);
        if (s.mode === 'error' || s.mode === 'stopping') {
          settle(false, s.mode);
          return;
        }
        if (s.playing && !started) {
          started = true;
          log(`[${ts()}] 开始播放 bar=${s.bar}/${s.totalBars} clock=${s.clockSource}`);
        }
        if (s.playing && s.bar !== lastBar) {
          lastBar = s.bar;
          lateCues = s.lateCues ?? lateCues;
          log(`[${ts()}] bar=${s.bar}/${s.totalBars} ${s.cursor?.clipName ?? ''}`);
        }
        if (started && s.mode === 'idle') {
          lateCues = s.lateCues ?? lateCues;
          cues = s.firedCues ?? cues;
          log(`[${ts()}] 播放结束：${s.bar} 圈，${cues} 条 cue，迟到 ${lateCues}，错误 ${errors}`);
          settle(errors === 0, 'end');
        }
      } else if (msg.type === 'cue' && started) {
        cues += 1;
      } else if (msg.type === 'log') {
        if (msg.entry.level === 'error' || /拒绝|阻塞|结束|失败/.test(msg.entry.message)) {
          log(`[${ts()}] ${msg.entry.level}：${msg.entry.message.slice(0, 160)}`);
        }
      }
    });

    ws.on('error', (err) => {
      log(`[${ts()}] 连接 Bridge 失败：${String(err)}`);
      settle(false, `连接 Bridge 失败（${url}）`);
    });
    ws.on('close', () => {
      if (!settled) settle(false, '连接被关闭');
    });

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        log(`[${ts()}] 超时 ${timeoutMs}ms，停止演奏`);
        settle(false, 'timeout');
      }, timeoutMs);
    }
  });
}
