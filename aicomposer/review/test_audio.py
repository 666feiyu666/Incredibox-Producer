"""静音、脉冲及噪声的离线测量测试。"""

import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import wave

import numpy as np

if __package__:
    from .audio import analyze, measure
else:
    from audio import analyze, measure


class AudioTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.path = Path(folder.name) / '测试 input.wav'

    def write_wav(self, data):
        with wave.open(str(self.path), 'wb') as output:
            output.setparams((data.shape[1], 2, 8000, 0, 'NONE', ''))
            output.writeframes(data.astype('<i2').tobytes())

    def test_silence_cli(self):
        self.write_wav(np.zeros((800, 1)))
        raw = subprocess.check_output([sys.executable, str(Path(__file__).with_name('audio.py')),
                                       str(self.path)])
        result = json.loads(raw)
        self.assertIsNone(result['peakDbfs'])
        self.assertIsNone(result['rmsDbfs'])
        self.assertEqual(result['quietRangesSec'], [[0, 0.1]])
        self.assertEqual(result['riseCount'], 0)
        self.assertNotIn('cycles', result)

    def test_opposite_channels_and_trim(self):
        data = np.zeros((1600, 2))
        data[0] = data[1200] = [32000, 32000]
        data[560] = [16384, -16384]
        self.write_wav(data)
        r = analyze(self.path, start=0.05, duration=0.1, cycle=0.08, grid=4)
        self.assertEqual((r['startSec'], r['endSec'], r['samplesPerChannel']), (0.05, 0.15, 800))
        self.assertEqual(r['channels'][0], r['channels'][1])
        self.assertEqual(r['peakDbfs'], -6.021)
        self.assertAlmostEqual(r['rmsDbfs'], 10 * np.log10(0.25 / 800), places=3)
        self.assertEqual(r['quietRangesSec'], [[0.05, 0.07], [0.09, 0.15]])
        self.assertEqual(r['riseCandidates'][0]['peakSec'], 0.07)
        first, tail = r['cycles']
        self.assertTrue(first['complete'])
        self.assertEqual([c['riseCount'] for c in first['cells']], [0, 1, 0, 0])
        self.assertFalse(tail['complete'])
        self.assertEqual(len(tail['cells']), 1)

    def test_rounding_and_tail(self):
        data = np.random.default_rng(1).normal(size=1020).astype('<f4') * 0.01
        r = measure(io.BytesIO(data.tobytes()), 1000, 1, 0, cycle=0.1007, grid=8)
        self.assertEqual(len(r['cycles']), 11)
        self.assertEqual(r['cycles'][9]['endSec'], 1.007)
        self.assertFalse(r['cycles'][-1]['complete'])
        self.assertEqual(sum(c['samples'] for row in r['cycles'] for c in row['cells']), len(data))

    def test_bounded_events(self):
        data = np.zeros(6000, dtype='<f4')
        data[::40] = 0.25
        r = measure(io.BytesIO(data.tobytes()), 1000, 1, 0)
        self.assertEqual(r['riseCount'], 149)
        self.assertEqual(r['quietCount'], 150)
        self.assertEqual(len(r['riseCandidates']), 100)
        self.assertEqual(len(r['quietRangesSec']), 100)

    def test_invalid_inputs(self):
        self.write_wav(np.zeros((800, 1)))
        for params in ({'duration': 0}, {'start': -1}, {'cycle': float('nan')},
                       {'grid': 0}, {'start': 1}):
            with self.subTest(params=params), self.assertRaises(ValueError):
                analyze(self.path, **params)
        for raw in (b'', b'1', np.array([np.nan], dtype='<f4').tobytes()):
            with self.assertRaises(ValueError):
                measure(io.BytesIO(raw), 1000, 1, 0)
        with self.assertRaises(ValueError):
            measure(io.BytesIO(bytes(20480)), 1000, 1, 0, cycle=0.008, grid=8)


if __name__ == '__main__':
    unittest.main()
