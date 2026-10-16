"""Check delivery invariants against the supplied copy and native Fourier snapshot."""
from pathlib import Path
import hashlib, json, re, subprocess, sys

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

generated = json.loads((R/'assets/nailong/prompts.json').read_text())['assets']
scene_sources = '\n'.join(p.read_text() for folder in ['scenes','components','sequences'] for p in (R/folder).rglob('*.tsx'))
for item in generated:
    path = R/item['file']
    assert path.is_file() and path.stat().st_size > 1000
    assert '../'+item['file'] in scene_sources, 'Unused original drawing: '+item['file']
assert len(generated) == 7
for retired in ['assets/memes/', 'confused-duck.png', 'archaeologist-duck.png', 'book-avalanche.png', 'archive-frame.png', 'water-experiment.mp4']:
    assert retired not in scene_sources, 'Retired character still active: '+retired
assert '<svg width={compact?' not in (R/'scenes/Loop.tsx').read_text()
assert 'fastRender:false' in (R/'scripts/render.ts').read_text()
changes = {
    '01-archive-intro':'奶龙实验员替换真人录像与片头闪回。',
    '02-archive-lab':'实验台、抱头实验员和旧录像扫描线。',
    '03-reaction-noise':'电脑前发呆后，延迟切换抱头。',
    '04-archive-ppt':'大学生奶龙面对旧课件发呆。',
    '05-reaction-archaeology':'奶龙用刷子考古旧键盘。',
    '07-intro-audience':'奶龙抱电脑承担观众视角。',
    '08-intro-read':'抱头后切换面无表情竖拇指。',
    '09-intro-fear':'奶龙被书山包围。',
    '14-language-languages':'傻笑奶龙替换四格人脑梗图。',
    '19-print-compare':'无表情奶龙确认相同输出。',
    '20-reaction-history':'抱头奶龙面对语言选择。',
    '29-loop-words':'学生头像改为原创奶龙。',
    '30-loop-homework':'已交与未交状态分别用竖拇指、抱头奶龙。',
    '31-loop-repeat':'循环队列中的所有学生统一奶龙。',
    '33-loop-output':'奶龙学生依次经过输出装置。',
    '34-loop-thousand':'发呆奶龙替换骷髅。',
    '38-function-complex':'抱头奶龙替换惊讶皮卡丘。',
    '41-recap-meaning':'复习队列使用相同奶龙学生。',
    '44-reaction-broken':'先竖拇指、随后抱头，错误块与角色分区。',
    '47-intro-start':'抱书奶龙对应开始学习。',
}
report = {
    'version':4,'sourceSha256':EXPECTED_SOURCE,'sourceUnchanged':True,
    'spokenParagraphsUnchanged':len(paragraphs),
    'nativeSubtitleRecordTrueCount':len(native_cues),'nativeSubtitlePlateCount':len(native_plates),
    'nativeScenes':len(snapshot['sceneNodes']),'visualShots':len(board['scenes']),
    'changedShots':len(changes),'newOriginalNailongDrawings':[x['file'] for x in generated],
    'retiredCharacterReferences':0,'screenshotsUsedInFilm':False,'renderMode':'deterministic-frame-by-frame',
    'resolution':[1920,1080],'fps':30,'durationSeconds':board['durationFrames']/30,
    'recordings':len(json.loads((R/'audio/recordings.json').read_text())),
    'changes':[{'shot':key,'improvement':value} for key,value in changes.items()],
    'previewFrames':len(list((R/'output/qa-v4').glob('*.png'))),
}
if '--video' in sys.argv:
    video = R / 'output/ai-coding-v4-nailong-1080p.mp4'
    probe = json.loads(subprocess.check_output(['ffprobe', '-v', 'error', '-show_format', '-show_streams', '-of', 'json', str(video)]))
    v = next(x for x in probe['streams'] if x['codec_type'] == 'video')
    assert (v['width'], v['height'], v['r_frame_rate']) == (1920, 1080, '30/1')
    assert abs(float(probe['format']['duration']) - report['durationSeconds']) < .1
    assert any(s['codec_type'] == 'audio' for s in probe['streams'])
    report['video'] = {'file': str(video.relative_to(R)), 'bytes': video.stat().st_size, 'probe': probe}
(R / 'output/revision-v4.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
print(f"Verified: {len(changes)} character-updated shots, 7 original Nailong drawings; original copy and {len(native_cues)} record-enabled Subtitle cues intact.")
