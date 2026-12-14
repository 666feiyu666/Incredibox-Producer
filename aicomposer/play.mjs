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
  const explicitTimeout = Number(options.timeoutMs) > 0;
  const cycleMs = (composition.timing.referenceDurationSec ?? 10) * 1000;
  const timeoutMs = explicitTimeout ? Number(options.timeoutMs) : cycleMs * 3 + 10000;
  const log = options.log ?? console.log;
  const runId = `aicomposer-${crypto.randomUUID()}`;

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
    let injectedAt;
    let failure;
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

    // 显式超时是整次请求的上限，默认只检测停滞，避免慢速音频设备误停长工程。
    const armTimeout = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        log(`[${ts()}] 超时 ${ms}ms，停止演奏`);
        settle(false, 'timeout');
      }, ms);
    };
    armTimeout(timeoutMs);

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
      if (msg.type === 'welcome' || msg.type === 'status') {
        if (!msg.guest) return settle(false, '游戏未连接');
        if (injectedAt !== undefined && injectedAt !== msg.guest.injectedAt) {
          return settle(false, '游戏控制器已重新连接，请检查舞台后重新播放');
        }
        injectedAt = msg.guest.injectedAt;
      } else if (msg.type === 'issues' && msg.runId === runId) {
        const errs = msg.issues.filter((i) => i.severity === 'error');
        errors += errs.length;
        log(`[${ts()}] 问题 ${msg.issues.length} 条（阻塞 ${errs.length}）`);
        for (const e of errs.slice(0, 5)) log(`   ✗ ${e.code}：${e.message}`);
        if (errs.length) {
          failure = errs[0].message;
          // 运行期错误之后 Guest 还会取消手势、确认舞台静音。
          if (!['game-control', 'cleanup'].includes(errs[0].code)) settle(false, failure);
        }
      } else if (msg.type === 'tick') {
        const s = msg.state;
        if (s.completion) {
          if (s.completion.runId !== runId) return;
          lateCues = s.lateCues;
          cues = s.firedCues;
          log(`[${ts()}] ${s.completion.reason} · ${cues} 条指令，迟到 ${lateCues}，错误 ${errors}`);
          settle(s.completion.reason === 'end' && errors === 0, failure ?? s.completion.reason);
          return;
        }
        if (s.cursor?.runId !== runId) return;
        options.onTick?.(s);
        if (s.mode === 'error') {
          settle(false, s.mode);
          return;
        }
        if (s.playing && !started) {
          started = true;
          log(`[${ts()}] 开始播放 bar=${s.bar}/${s.totalBars} clock=${s.clockSource}`);
        }
        if (s.playing && s.bar !== lastBar) {
          lastBar = s.bar;
          if (!explicitTimeout) {
            const bonus = composition.clips.find(clip => clip.id === s.cursor.clipId)?.bonus;
            armTimeout(timeoutMs + (bonus ? 65000 : 0));
          }
          lateCues = s.lateCues ?? lateCues;
          log(`[${ts()}] bar=${s.bar}/${s.totalBars} ${s.cursor?.clipName ?? ''}`);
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

  });
}
