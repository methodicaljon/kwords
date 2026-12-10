#!/usr/bin/env python3
"""Record every Kwords line with Microsoft en-US-AnaNeural at rate -12%.

Writes audio/<slug>.mp3 and audio/manifest.json (exact spoken text -> file).
Re-running skips clips that are already on disk.
"""
import asyncio
import hashlib
import json
import re
import sys
from pathlib import Path

import edge_tts

ROOT = Path(__file__).resolve().parents[1]
HTML = (ROOT / 'index.html').read_text(encoding='utf-8')
OUT = ROOT / 'audio'
VOICE = 'en-US-AnaNeural'
RATE = '-12%'


def slug(text):
    s = text.lower().replace('&', ' and ')
    s = s.replace("'", '').replace('’', '')
    s = re.sub(r'[^a-z0-9]+', '-', s).strip('-')
    return (s or 'clip')[:72]


def words():
    section = HTML.split('const LEVELS', 1)[1].split('const WORDS', 1)[0]
    found = re.findall(r"\['([a-z]+)',", section)
    if len(found) != 106:
        sys.exit(f'expected 106 words, found {len(found)}')
    return found


def stickers():
    section = HTML.split('const STICKERS', 1)[1].split('];', 1)[0]
    found = re.findall(r",\s*'([^']+)'\]", section)
    if len(found) != 40:
        sys.exit(f'expected 40 stickers, found {len(found)}: {found}')
    return found


def warmups():
    found = re.findall(r"say: '([^']+)'", HTML)
    if len(found) != 10:
        sys.exit(f'expected 10 warm-ups, found {len(found)}')
    return found


def colouring():
    section = HTML.split('const BOOKS', 1)[1].split('];', 1)[0]
    names = re.findall(r"\['[a-z]+',\s*'([^']+)'\]", section)
    if len(names) != 19:
        sys.exit(f'expected 19 colouring pages, found {len(names)}: {names}')
    return [f"Let's colour the {name.lower()}!" for name in names]


def letters():
    named = [f'{c}.' for c in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ']
    named.append('zed')
    return named


# One short burst, three times, with the pauses in the recording.
# Spellings were checked with faster-whisper (base.en). "cuh" was heard as the
# letters C-H, and "guh" as G-H, so hard c and g use "kah" and "gah".
PHONICS = {
    'a': 'ah... ah... ah...',
    'e': 'eh! eh! eh!',
    'i': 'iff... iff... iff...',
    'o': 'aw... aw... aw...',
    'u': 'uhh... uhh... uhh...',
    'b': 'buh... buh... buh...',
    'c': 'kah... kah... kah...',
    'd': 'duh... duh... duh...',
    'f': 'fuh... fuh... fuh...',
    'g': 'gah... gah... gah...',
    'h': 'huh... huh... huh...',
    'j': 'juh... juh... juh...',
    'k': 'kah... kah... kah...',
    'l': 'lah... lah... lah...',
    'm': 'muh... muh... muh...',
    'n': 'nuh... nuh... nuh...',
    'p': 'pah... pah... pah...',
    'q': 'kwuh... kwuh... kwuh...',
    'r': 'ruh... ruh... ruh...',
    's': 'sss... sss... sss...',
    't': 'tuh... tuh... tuh...',
    'v': 'vuh... vuh... vuh...',
    'w': 'wuh... wuh... wuh...',
    'x': 'ks... ks... ks...',
    'y': 'yuh... yuh... yuh...',
    'z': 'zzz... zzz... zzz...',
}


def lines():
    ws = words()
    ls = letters()
    out = {
        'Our word today is',
        "Finish today's word to get your first sticker!",
        'Great job, superstar!',
        'Hi, superstar!',
        'Great job!',
        'Yay!',
        'You did it!',
        'Super!',
        'Nice!',
        'Good!',
        'Yes!',
        'Great tracing!',
        'Beautiful letters!',
        'Wow, nice tracing!',
    }
    out.update(warmups())
    out.update(stickers())
    out.update(colouring())
    out.update(ws)
    for w in ws:
        out.add(f'Find the {w}!')
        out.add(f'Yes! {w}!')
        out.add(f"That's a {w}.")
        out.add(f'Trace the word {w}')
        out.add(f'Build the word {w}. Tap the letters in order.')
    for name in ls:
        out.add(name)
        out.add(f'Trace the letter {name}')
        out.add(f'Not {name}')
        out.add(f'Find {name}')
    out.update(PHONICS.values())
    return sorted(out)


def filenames(texts):
    used = {}
    mapping = {}
    for text in texts:
        base = slug(text)
        name = base
        if name in used and used[name] != text:
            name = f'{base}-{hashlib.sha1(text.encode()).hexdigest()[:6]}'
        used[name] = text
        mapping[text] = name + '.mp3'
    return mapping


async def save(text, path, sem):
    if path.exists() and path.stat().st_size > 400:
        return
    last = None
    for attempt in range(5):
        try:
            async with sem:
                comm = edge_tts.Communicate(text, VOICE, rate=RATE)
                await comm.save(str(path))
            if path.stat().st_size < 400:
                raise RuntimeError('clip too small')
            return
        except Exception as exc:  # network blips from the voice service
            last = exc
            await asyncio.sleep(1.2 * (attempt + 1))
    raise RuntimeError(f'failed {text!r}: {last}')


async def main():
    texts = lines()
    mapping = filenames(texts)
    OUT.mkdir(exist_ok=True)
    print(f'{len(mapping)} clips', flush=True)
    sem = asyncio.Semaphore(6)
    await asyncio.gather(*(save(text, OUT / fn, sem) for text, fn in mapping.items()))
    manifest = OUT / 'manifest.json'
    manifest.write_text(json.dumps(mapping, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')
    total = sum((OUT / fn).stat().st_size for fn in mapping.values())
    print(f'wrote {len(mapping)} files, {total} bytes', flush=True)


if __name__ == '__main__':
    asyncio.run(main())
