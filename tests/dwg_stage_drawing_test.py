import hashlib
import importlib.util
import json
import math
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

spec = importlib.util.spec_from_file_location("drawing", Path(__file__).parents[1] / "tools/dwg-analysis/stage-drawing.py")
drawing = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drawing)


def line(a, b):
    return dict(type='LINE', points=[a, b], dwgHandle='1A', layer='walls')


class Drawing(unittest.TestCase):
    def test_leaf_needs_a_finite_jamb_at_the_hinge(self):
        leaf = line([0, -0.15], [0, 0.9])
        arc = dict(type='ARC', centre=[0, 0], radius=0.9, layer='walls', startAngle=0, endAngle=math.pi / 2)
        for gap in [0, 0.001]:
            hits = drawing.split_jambs([leaf, arc, line([-1, 0], [-gap, 0])], ['walls'], 1)
            self.assertEqual(len(hits), int(not gap))
            if hits:
                self.assertLess(math.dist(hits[id(leaf['points'])], [0, 0]), 1e-10)
        self.assertEqual(leaf['points'], [[0, -0.15], [0, 0.9]])

    def test_intake_preserves_tags_and_rejects_reused_panels(self):
        with TemporaryDirectory() as folder:
            out = Path(folder)
            (out/'stage').mkdir()
            (out/'source').mkdir()
            (out/'source'/'test.dwg').write_bytes(b'original')
            config = dict(sheet='A', name='Ground', ordinal=1, expectedRooms=1)
            recipe = dict(metresPerUnit=1, unitBasis='fixture', nameTag='USE', numberTag='NUM', layers=['walls'],
                          buildings=[dict(code='B', name='Test', floors=[config])],
                          sourceSha256=hashlib.sha256(b'original').hexdigest())
            sheet = dict(bounds=dict(minX=0, maxX=5, minY=0, maxY=5), rows=[
                dict(type='ATTRIB', tag='NUM', insert='1', text='A1', layer='text', centre=[1, 2]),
                dict(type='ATTRIB', tag='USE', insert='1', text='Lobby', layer='text', centre=[1, 1]),
                line([0, 0], [4, 0])])
            source = dict(name='test.dwg', recipe=recipe, sheets={'A': sheet}, insunits=0)
            drawing.stage(source, out)
            data = json.loads((out/'intake.json').read_text())
            room = data['buildings'][0]['floors'][0]['rooms'][0]
            self.assertEqual((room['number'], room['name'], room['routingEligible']), ('A1', 'Lobby', False))
            self.assertEqual(data['graphEdges'], [])
            config['expectedRooms'] = 2
            with self.assertRaisesRegex(ValueError, 'counts'):
                drawing.stage(source, out)
            config['expectedRooms'] = 1
            recipe['buildings'][0]['floors'].append(dict(config, ordinal=2))
            with self.assertRaisesRegex(ValueError, 'Overlapping'):
                drawing.stage(source, out)
