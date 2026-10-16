"""Check delivery invariants against the supplied copy and native Fourier snapshot."""
from pathlib import Path
import hashlib, json, re, subprocess, sys
from active_inputs import active_inputs
from PIL import Image

R = Path(__file__).resolve().parents[1]
EXPECTED_SOURCE = '46eeaf5b950eeec2bcf6b76b7e7157e2492a3c04579048b1cbb0c92bb8de0ab6'
source = (R / '文案.md').read_bytes()
assert hashlib.sha256(source).hexdigest() == EXPECTED_SOURCE, 'Original copy changed'
board = json.loads((R / 'storyboard.json').read_text())
paragraphs, in_code = [], False
for line in source.decode().splitlines():
    s = line.strip()
    if s.startswith('```'):
        in_code = not in_code
        continue
    if s and not in_code and not s.startswith(('#', '【', '`')):
        paragraphs.append(s)
cues = [cue for shot in board['scenes'] for cue in shot['cues']]
assert ''.join(c['text'] for c in cues) == ''.join(paragraphs)
assert len({c['id'] for c in cues}) == len(cues)

snapshot = json.loads((R / '.render-cache/resolved-project.json').read_text())
native_cues, native_plates = [], []
for scene in snapshot['sceneNodes']:
    nodes = scene['project']['nodes']
    subtitles = [n for n in nodes if n['kind'] == 'subtitle']
    native_cues.extend(subtitles)
    by_id = {n['id']: n for n in nodes}
    for subtitle in subtitles:
        assert subtitle['record'] is True
        plate = by_id['plate-' + subtitle['id']]
        assert plate['kind'] == 'image'
        assert (plate['startFrame'], plate['durationFrames']) == (subtitle['startFrame'], subtitle['durationFrames'])
        assert plate['width'] >= subtitle['width'] + 65, subtitle['id']
        assert plate['y'] == subtitle['y'] and plate['layer'] < subtitle['layer']
        native_plates.append(plate)
assert [c['content'] for c in native_cues] == [c['text'] for c in cues]
assert snapshot['totalFrames'] == board['durationFrames']

generated = json.loads((R/'assets/nailong-v5/prompts.json').read_text())['assets']
active_paths,source_files=active_inputs()
assert len(generated)>=30
image_details=[]
for item in generated:
    path=(R/item['file']).resolve()
    assert path.is_file() and path.stat().st_size>1000
    assert path in active_paths, 'Unreferenced new drawing: '+item['file']
    with Image.open(path) as im:
        alpha=im.getchannel('A').getextrema() if im.mode=='RGBA' else None
        image_details.append({'file':item['file'],'size':list(im.size),'mode':im.mode,'alphaRange':alpha,'sha256':hashlib.sha256(path.read_bytes()).hexdigest()})
assert len({x['sha256'] for x in image_details})==len(generated), 'Duplicate drawings'
retired=[p for p in active_paths if '/assets/generated/' in str(p) or '/assets/memes/' in str(p) or p.name in ['confused-duck.png','function-machine.png','software-city.png']]
assert not retired, 'Retired style still active: '+str(retired)
films=[n for scene in snapshot['sceneNodes'] for n in scene['project']['nodes'] if n['kind']=='video']
assert len(films)==2 and all(n['src']=='assets/video/water-experiment.mp4' for n in films)
assert [n['inFrame'] for n in films]==[0,360]
assert (R/'assets/images/archive-frame.png').resolve() in active_paths
assert (R/'assets/nailong/student-lab.png').resolve() not in active_paths
assert 'fastRender:false' in (R/'scripts/render.ts').read_text()
report = {
    'version':5,'sourceSha256':EXPECTED_SOURCE,'sourceUnchanged':True,
    'spokenParagraphsUnchanged':len(paragraphs),
    'nativeSubtitleRecordTrueCount':len(native_cues),'nativeSubtitlePlateCount':len(native_plates),
    'nativeScenes':len(snapshot['sceneNodes']),'visualShots':len(board['scenes']),
    'newOriginalDrawings':len(generated),'assets':image_details,
    'originalOpeningVideoRetained':True,'originalOpeningVideoSourceInFrames':[0,360],
    'newCartoonMonitor':'assets/nailong-v5/class-monitor.png',
    'retiredGenericSceneryAndPropsReferenced':0,
    'ending':'Nailong assembles code modules into a useful student grade-management application.',
    'renderMode':'deterministic-frame-by-frame','resolution':[1920,1080],'fps':30,
    'durationSeconds':board['durationFrames']/30,
    'recordings':len(json.loads((R/'audio/recordings.json').read_text())),
    'previewFrames':len(list((R/'output/qa-v5').glob('*.png'))),
    'generationMode':'built-in image_gen','promptSet':'assets/nailong-v5/prompts.json'
}
if '--video' in sys.argv:
    video = R / 'output/ai-coding-v5-nailong-1080p.mp4'
    probe = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', str(video)]))
    v = next(x for x in probe['streams'] if x['codec_type'] == 'video')
    assert (v['width'], v['height'], v['r_frame_rate']) == (1920, 1080, '30/1')
    assert abs(float(probe['format']['duration']) - report['durationSeconds']) < .1
    assert any(s['codec_type'] == 'audio' for s in probe['streams'])
    report['video'] = {'file': str(video.relative_to(R)), 'bytes': video.stat().st_size, 'probe': probe}
(R / 'output/revision-v5.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
print(f"Verified: {len(generated)} distinct original drawings active; original opening video retained; original copy and {len(native_cues)} record-enabled Subtitle cues intact.")
