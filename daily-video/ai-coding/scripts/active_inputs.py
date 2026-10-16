"""Resolve material provenance from the compiled native project and local imports."""
from pathlib import Path
import json,re
R=Path(__file__).resolve().parents[1]
def active_inputs():
 snapshot=json.loads((R/'.render-cache/resolved-project.json').read_text())
 paths=set();pending=[]
 def visit(project):
  for node in project.get('nodes',[]):
   for key in ['sourcePath','fontPath']:
    if node.get(key):paths.add(Path(node[key]).resolve())
   if node.get('voice',{}).get('sourcePath'):paths.add(Path(node['voice']['sourcePath']).resolve())
   if node.get('componentPath'):pending.append(Path(node['componentPath']).resolve())
  for scene in project.get('sceneNodes',[]):visit(scene['project'])
 visit(snapshot)
 source_files=set()
 while pending:
  path=pending.pop()
  if path in source_files or not path.is_file():continue
  source_files.add(path);paths.add(path)
  if path.suffix not in ['.tsx','.ts','.js','.jsx']:continue
  for spec in re.findall(r'(?:from\s*|import\s*)[\'\"]([^\'\"]+)[\'\"]',path.read_text()):
   if not spec.startswith('.'):continue
   base=(path.parent/spec).resolve()
   candidates=[base,Path(str(base)+'.tsx'),Path(str(base)+'.ts'),base/'index.tsx',base/'index.ts']
   target=next((p for p in candidates if p.is_file()),None)
   if target is not None:
    paths.add(target)
    if target.suffix in ['.tsx','.ts','.jsx','.js']:pending.append(target)
 return paths,source_files
