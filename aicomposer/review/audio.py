"""只读测量本地录音的电平、能量变化和已知循环窗口。"""

import argparse
import json
import math
from pathlib import Path
import subprocess

import numpy as np


MAX_EVENTS = 100
MAX_CELLS = 4096
QUIET_POWER = 10 ** (-40 / 10)
RISE_RATIO = 10 ** (6 / 10)


def db(power):
    return round(10 * math.log10(power), 3) if power > 0 else None


def measure(stream, rate, channels, start, cycle=None, grid=8):
    """从交错浮点 PCM 分块测量。start 是首个样本在原录音中的编号。"""
    hop = max(1, round(rate * 0.02))
    stride = 4 * channels
    peaks = np.zeros(channels)
    energy = np.zeros(channels)
    frames = 0
    quiet, rises, cycles = [], [], []
    quiet_start = previous = None
    quiet_count = rise_count = 0
    cell = cell_start = cell_rises = 0
    cell_energy = 0.0
    if cycle is not None and cycle * rate < grid:
        raise ValueError('每格至少需要一个采样点，请调整 --cycle 或 --grid')

    def seconds(index):
        return round((start + index) / rate, 9)

    def close_quiet(end):
        nonlocal quiet_start, quiet_count
        if quiet_start is not None:
            quiet_count += 1
            if len(quiet) < MAX_EVENTS:
                quiet.append([seconds(quiet_start), seconds(end)])
            quiet_start = None

    def close_cell(end, complete):
        nonlocal cell, cell_start, cell_energy, cell_rises
        if cell >= MAX_CELLS:
            raise ValueError('超过 4096 格，请用 --start 与 --duration 分段测量')
        if cell % grid == 0:
            cycles.append({'cycle': len(cycles) + 1, 'startSec': seconds(cell_start),
                           'complete': False, 'cells': []})
        row = cycles[-1]
        row['cells'].append({'samples': end - cell_start,
                             'rmsDbfs': db(cell_energy / (end - cell_start)),
                             'riseCount': cell_rises})
        row['endSec'] = seconds(end)
        row['complete'] = complete and len(row['cells']) == grid
        cell += 1
        cell_start, cell_energy, cell_rises = end, 0.0, 0

    while chunk := stream.read(hop * stride):
        if len(chunk) % stride:
            raise ValueError('解码样本不完整')
        data = np.frombuffer(chunk, dtype='<f4').reshape(-1, channels)
        if not np.isfinite(data).all():
            raise ValueError('录音含无效采样值')
        peaks = np.maximum(peaks, np.abs(data).max(axis=0))
        squares = np.square(data, dtype=np.float64)
        energy += squares.sum(axis=0)
        # 先对每个声道平方再取平均，避免反相声道相消。
        power = squares.mean(axis=1)
        level = power.mean()
        if level < QUIET_POWER:
            if quiet_start is None:
                quiet_start = frames
        else:
            close_quiet(frames)
        peak_at = None
        if previous is not None and level >= max(QUIET_POWER, previous * RISE_RATIO):
            rise_count += 1
            peak_at = frames + int(power.argmax())
            if len(rises) < MAX_EVENTS:
                rises.append({'peakSec': seconds(peak_at), 'windowRmsDbfs': db(level)})
        previous = level
        end = frames + len(data)
        if cycle is not None:
            pos = frames
            while pos < end:
                # 每条边界从原点算，避免逐格舍入误差累积。
                boundary = round((cell + 1) * cycle * rate / grid)
                stop = min(end, boundary)
                cell_energy += power[pos - frames:stop - frames].sum()
                if peak_at is not None and pos <= peak_at < stop:
                    cell_rises += 1
                if stop == boundary:
                    close_cell(stop, True)
                pos = stop
        frames = end

    if not frames:
        raise ValueError('所选范围没有音频样本')
    close_quiet(frames)
    if cycle is not None and cell_start < frames:
        close_cell(frames, False)
    result = {
        'sampleRate': rate, 'samplesPerChannel': frames,
        'startSec': seconds(0), 'endSec': seconds(frames),
        'peakDbfs': db(peaks.max() ** 2), 'rmsDbfs': db(energy.mean() / frames),
        'channels': [{'peakDbfs': db(peak ** 2), 'rmsDbfs': db(total / frames)}
                     for peak, total in zip(peaks, energy)],
        'windowSamples': hop, 'quietBelowDbfs': -40, 'minRiseDb': 6,
        'quietCount': quiet_count, 'quietRangesSec': quiet,
        'riseCount': rise_count, 'riseCandidates': rises, 'eventLimitPerList': MAX_EVENTS,
    }
    if cycle is not None:
        result.update(cycleSec=cycle, grid=grid, cycles=cycles)
    return result


def analyze(path, start=0, duration=None, cycle=None, grid=8):
    if not path.is_file():
        raise ValueError('请提供本地音频文件')
    if not math.isfinite(start) or start < 0:
        raise ValueError('--start 必须是非负有限秒数')
    if any(t is not None and (not math.isfinite(t) or t <= 0) for t in (duration, cycle)):
        raise ValueError('--duration 和 --cycle 必须是正的有限秒数')
    if not 1 <= grid <= MAX_CELLS:
        raise ValueError('--grid 必须在 1 至 4096 之间')
    source = ['-v', 'error', '-protocol_whitelist', 'file', '-i', str(path.resolve())]
    meta = subprocess.check_output(['ffprobe', *source, '-select_streams', 'a:0',
                                    '-show_entries', 'stream=sample_rate,channels', '-of', 'json'])
    streams = json.loads(meta)['streams']
    if not streams:
        raise ValueError('文件中没有音频流')
    rate = int(streams[0]['sample_rate'])
    channels = streams[0]['channels']
    if channels not in (1, 2) or rate <= 0:
        raise ValueError('需要有效采样率的单声道或双声道录音')
    first = round(start * rate)
    trim = f'atrim=start_sample={first}'
    if duration is not None:
        trim += f':end_sample={round((start + duration) * rate)}'
    cmd = ['ffmpeg', '-nostdin', '-xerror', *source, '-map', '0:a:0', '-af', trim,
           '-f', 'f32le', 'pipe:1']
    with subprocess.Popen(cmd, stdout=subprocess.PIPE) as proc:
        try:
            report = measure(proc.stdout, rate, channels, first, cycle, grid)
        except BaseException:
            proc.kill()
            raise
        if proc.wait():
            raise ValueError('FFmpeg 解码失败')
    return report


def main():
    parser = argparse.ArgumentParser(
        description='只读测量本地录音。能量上升仅供定位，不能据此认定音乐起音或听感。',
        epilog='依赖 NumPy、ffmpeg 和 ffprobe。静音电平为 null。时刻相对原文件，区间左闭右开。'
               '低电平与上升候选各列前 100 项，轮内测量最多 4096 格。')
    parser.add_argument('audio', type=Path, help='本地文件，读取第一条音轨')
    parser.add_argument('--start', type=float, default=0, help='起点秒数，分轮时须指向循环头')
    parser.add_argument('--duration', type=float, help='分析秒数，默认到文件末尾')
    parser.add_argument('--cycle', type=float, help='已知循环秒数，省略则不分轮')
    parser.add_argument('--grid', type=int, help='每轮等分格数，默认 8')
    args = parser.parse_args()
    if args.grid is not None and args.cycle is None:
        parser.error('--grid 需要 --cycle')
    try:
        result = analyze(args.audio, args.start, args.duration, args.cycle,
                         args.grid if args.grid is not None else 8)
    except (ValueError, OverflowError, OSError, subprocess.SubprocessError) as error:
        parser.error(str(error))
    print(json.dumps(result, allow_nan=False))


if __name__ == '__main__':
    main()
