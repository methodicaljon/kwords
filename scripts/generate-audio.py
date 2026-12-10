#!/usr/bin/env python3
"""Record Kwords lines.

Words, praise and sentences: Microsoft en-US-AnaNeural.
The 106 vocabulary words are at natural rate. Isolated words such as "cat"
were heard as a different word when Ana was slowed ("cut", "pah").
Sentences and praise stay at -12%.

Letter names and phonics hints: en-US-JennyNeural at -15%.
A few letters are spoken from a tuned spelling so speech-to-text hears the
letter, not a different one. The manifest key stays what the app asks for.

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
ANA = 'en-US-AnaNeural'
JENNY = 'en-US-JennyNeural'
ANA_RATE = '-12%'
WORD_RATE = '+0%'
JENNY_RATE = '-15%'
PITCH = '+0Hz'

# Manifest key -> text Jenny actually speaks. "G." was heard as T, "N." as
# "and", "Z." as C, and "zed" as "said".
LETTER_TTS = {f'{c}.': f'{c}.' for c in 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'}
LETTER_TTS.update({
    'G.': 'G,',
    'H.': 'H,',
    'L.': 'L,',
    'N.': 'enn.',
    'Z.': 'Zee!',
    'zed': 'z-ed',
})

# Same strings as PHONICS in index.html. Checked with faster-whisper base.en.
PHONICS = {
    'a': 'ah... ah... ah...',
    'e': 'ehh... ehh... ehh...',
    'i': 'if... if... if...',
    'o': 'aww... aww... aww...',
    'u': 'uhh... uhh... uhh...',
    'b': 'buh... buh... buh...',
    'c': 'k... k... k...',
    'd': 'duh... duh... duh...',
    'f': 'fuh. fuh. fuh.',
    'g': 'gah... gah... gah...',
    'h': 'huh... huh... huh...',
    'j': 'jah... jah... jah...',
    'k': 'k... k... k...',
    'l': 'lah... lah... lah...',
    'm': 'muh... muh... muh...',
    'n': 'nnn... nnn... nnn...',
    'p': 'pah... pah... pah...',
    'q': 'kwuh... kwuh... kwuh...',
    'r': 'rruh... rruh... rruh...',
    's': 'sss... sss... sss...',
    't': 't, t, t',
    'v': 'vah... vah... vah...',
    'w': 'wuh... wuh... wuh...',
    'x': 'ks... ks... ks...',
    'y': 'yuh... yuh... yuh...',
    'z': 'zzz... zzz... zzz...',
}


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


def page_phonics():
    block = HTML.split('const PHONICS = {', 1)[1].split('};', 1)[0]
    found = dict(re.findall(r"([a-z]): '([^']+)'", block))
    if found != PHONICS:
        sys.exit('PHONICS in index.html does not match scripts/generate-audio.py')
    return found


def specs():
    """Manifest key -> (spoken text, voice, rate)."""
    page_phonics()
    items = {}

    def add(key, text=None, voice=ANA, rate=ANA_RATE):
        items[key] = (text if text is not None else key, voice, rate)

    for line in (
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
    ):
        add(line)
    for line in warmups():
        add(line)
    for line in stickers():
        add(line)
    for line in colouring():
        add(line)
    ws = words()
    for w in ws:
        add(w, rate=WORD_RATE)
        add(f'Find the {w}!')
        add(f'Yes! {w}!')
        add(f"That's a {w}.")
        add(f'Trace the word {w}')
        add(f'Build the word {w}. Tap the letters in order.')
    for name in letters():
        add(name, text=LETTER_TTS[name], voice=JENNY, rate=JENNY_RATE)
        add(f'Trace the letter {name}')
        add(f'Not {name}')
        add(f'Find {name}')
    for line in PHONICS.values():
        add(line, voice=JENNY, rate=JENNY_RATE)
    return items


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


async def save(text, path, voice, rate, sem):
    if path.exists() and path.stat().st_size > 400:
        return False
    last = None
    for attempt in range(5):
        try:
            async with sem:
                comm = edge_tts.Communicate(text, voice, rate=rate, pitch=PITCH)
                await comm.save(str(path))
            if path.stat().st_size < 400:
                raise RuntimeError('clip too small')
            return True
        except Exception as exc:  # network blips from the voice service
            last = exc
            await asyncio.sleep(1.2 * (attempt + 1))
    raise RuntimeError(f'failed {text!r}: {last}')


async def main():
    chosen = specs()
    mapping = filenames(chosen)
    OUT.mkdir(exist_ok=True)
    print(f'{len(mapping)} clips', flush=True)
    sem = asyncio.Semaphore(6)
    await asyncio.gather(*(
        save(text, OUT / mapping[key], voice, rate, sem)
        for key, (text, voice, rate) in chosen.items()
    ))
    keep = set(mapping.values())
    for path in OUT.glob('*.mp3'):
        if path.name not in keep:
            path.unlink()
    manifest = OUT / 'manifest.json'
    manifest.write_text(json.dumps(mapping, ensure_ascii=False, indent=2, sort_keys=True) + '\n', encoding='utf-8')
    total = sum((OUT / fn).stat().st_size for fn in mapping.values())
    print(f'wrote {len(mapping)} files, {total} bytes', flush=True)


if __name__ == '__main__':
    asyncio.run(main())
