"""
一键同步 pdd-ego-listing 插件到两个 GitHub 仓库：
  1) openclaw-xian/dsh-plugin-pdd-ego   （插件仓库，DSH 加载）
  2) world-geniuses/LanJiaoSkills        （skill 集合，插件形态放 skill/商品上架/）

用法：python sync_all.py
"""
import io
import os
import json
import shutil
import subprocess
import base64
import sys

PLUGIN = r'D:\dsh-plugins\dsh-plugin-pdd-ego'
PROFILE = r'C:\Users\Administrator\.dsh\profiles\desktop\node_modules\dsh-plugin-pdd-ego'
REPO_PKG = r'D:\dsh-plugins\_pdd-ego-repo\dsh-plugin-pdd-ego'

# 需要同步的文件（相对 PLUGIN）
FILES = [
    'package.json',
    'lib/index.mjs',
    'skill/SKILL.md',
    'skill/references/concurrency-recovery.md',
    'skill/references/SKILL-v1.1.67-完整版.md',
    'scripts/pdd_flow_ego.mjs',
    'scripts/run_listing_ego.mjs',
    'scripts/cli-ego.mjs',
    'scripts/scrape_profile.mjs',
    'scripts/ASK-BEFORE-LISTING.md',
    'scripts/tools/read_excel.py',
    'scripts/tools/build_product.py',
    'scripts/tools/xlsx_to_product.py',
    'scripts/tools/make_pack.py',
    'scripts/tools/make_template.py',
    'docs/素材包出包规范.md',
    'docs/单维与自带区-实测补充.md',
    'docs/templates/素材包模板.xlsx',
]


def gh(args, data=None):
    r = subprocess.run(['gh'] + args, input=data, capture_output=True, text=True,
                       encoding='utf-8', errors='replace')
    if r.returncode:
        raise RuntimeError('gh %s failed: %s' % (' '.join(args[:3]), (r.stderr or '')[:300]))
    return r.stdout


def push(repo, prefix_map, message, branch='master'):
    """prefix_map: {本地相对路径: 仓库路径}"""
    ref = json.loads(gh(['api', 'repos/%s/git/ref/heads/%s' % (repo, branch)]))
    head = ref['object']['sha']
    base_tree = json.loads(gh(['api', 'repos/%s/git/commits/%s' % (repo, head)]))['tree']['sha']
    entries = []
    for rel, remote in prefix_map.items():
        local = os.path.join(PLUGIN, rel.replace('/', os.sep))
        if not os.path.isfile(local):
            print('  [skip]', rel)
            continue
        with open(local, 'rb') as f:
            content = f.read()
        body = json.dumps({'content': base64.b64encode(content).decode(), 'encoding': 'base64'})
        blob = json.loads(gh(['api', '-X', 'POST', 'repos/%s/git/blobs' % repo, '--input', '-'], data=body))['sha']
        entries.append({'path': remote, 'mode': '100644', 'type': 'blob', 'sha': blob})
        print('  [blob]', remote, len(content))
    if not entries:
        print('  无可上传')
        return None
    body = json.dumps({'base_tree': base_tree, 'tree': entries})
    tree = json.loads(gh(['api', '-X', 'POST', 'repos/%s/git/trees' % repo, '--input', '-'], data=body))['sha']
    body = json.dumps({'message': message, 'tree': tree, 'parents': [head]})
    commit = json.loads(gh(['api', '-X', 'POST', 'repos/%s/git/commits' % repo, '--input', '-'], data=body))['sha']
    gh(['api', '-X', 'PATCH', 'repos/%s/git/refs/heads/%s' % (repo, branch), '--input', '-'],
       data=json.dumps({'sha': commit, 'force': False}))
    print('  [done] %s -> %s' % (repo, commit[:8]))
    return commit


def main():
    ver = json.load(io.open(os.path.join(PLUGIN, 'package.json'), encoding='utf-8-sig')).get('version')
    msg = 'chore: 同步到 v%s' % ver
    print('=== 版本 %s ===' % ver)

    print('\n[1/3] 同步本地三处副本')
    for rel in FILES:
        src = os.path.join(PLUGIN, rel.replace('/', os.sep))
        if not os.path.isfile(src):
            continue
        for root in [PROFILE, REPO_PKG]:
            dst = os.path.join(root, rel.replace('/', os.sep))
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy(src, dst)
    print('  完成')

    print('\n[2/3] 推 openclaw-xian/dsh-plugin-pdd-ego')
    push('openclaw-xian/dsh-plugin-pdd-ego', {r: r for r in FILES}, msg)

    print('\n[3/3] 推 world-geniuses/LanJiaoSkills（插件形态放 skill/商品上架/）')
    push('world-geniuses/LanJiaoSkills', {r: 'skill/商品上架/' + r for r in FILES}, msg, 'main')

    print('\n全部完成')


if __name__ == '__main__':
    main()
