#!/usr/bin/env python3
"""Stage an app's hosted Safari web extensions (its `webExtensions`) into <registry>/build/<app>/,
where scripts/project.py takes them, built by packages/live-extensions from a sites file:

    python3 scripts/stage-extensions.py live-a                       # the demo's, for the demo pod
    python3 scripts/stage-extensions.py --sites ~/.local/share/video-services/sites.json APP

Without --sites (or $VIDEO_SITES_FILE) it builds the demo's: each extension's source is a public
plug-in of the same name (plugins/<source>, its extension.json), the PC is the registry's
pcServer (its download lists) and fileServer (its file-host queue), and the hosting app is this
one. Runs on the PC (Node and the repository); the Mac only compiles the staged files."""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import urlsplit
sys.path.insert(0, str(Path(__file__).resolve().parent))
from registry import ENGINE, Registry

REPOSITORY = ENGINE.parents[1]
FILES = ['manifest.json', 'content.js', 'background.js']


def demo_sites(registry, config):
    """The demo's sites file for the extensions: every source a public plug-in."""
    pc, files = urlsplit(registry.get('pcServer', 'https://localhost:29999')), urlsplit(registry.get('fileServer', 'https://localhost:29998'))
    if pc.hostname != files.hostname: raise SystemExit('pcServer and fileServer must name the same PC')
    sites, hosts = [], []
    for extension in config['webExtensions'].values():
        source = extension['source']
        spec = json.loads((REPOSITORY / 'plugins' / source / 'extension.json').read_text())
        (hosts if spec['kind'] == 'send-to-pc' else sites).append({'id': source, 'plugin': 'plugin-' + source})
    return {'extensions': {'pc': f'{pc.scheme}://{pc.hostname}', 'hostApp': config['name'],
                           'ports': {'lists': pc.port or 443, 'files': files.port or 443}},
            'sites': sites, 'fileHosts': hosts}


def stage(registry, key, sites_file=None):
    config = registry.apps[key]
    web = config.get('webExtensions', {})
    if not web: return []
    with tempfile.TemporaryDirectory() as temporary:
        if not sites_file:
            sites_file = Path(temporary) / 'sites.json'
            sites_file.write_text(json.dumps(demo_sites(registry, config)))
        environment = dict(os.environ, VIDEO_SITES_FILE=str(sites_file))
        subprocess.run(['node', str(REPOSITORY / 'packages/live-extensions/scripts/build.mjs'), *[e['source'] for e in web.values()]],
                       cwd=REPOSITORY, env=environment, check=True)
    staged = []
    for suffix, extension in web.items():
        target = registry.root / 'build' / key / suffix
        target.mkdir(parents=True, exist_ok=True)
        for name in FILES: shutil.copyfile(REPOSITORY / 'dist/extension' / extension['source'] / name, target / name)
        staged.append(target)
    return staged


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    parser.add_argument('--registry')
    parser.add_argument('--sites', default=os.environ.get('VIDEO_SITES_FILE'))
    parser.add_argument('app')
    args = parser.parse_args()
    registry = Registry(args.registry)
    if args.app not in registry.apps: raise SystemExit('Supply exactly one app: ' + ', '.join(registry.apps))
    for folder in stage(registry, args.app, args.sites): print(f'Staged {folder}')
