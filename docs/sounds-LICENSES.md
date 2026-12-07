# Sound licences

Every audio file the room ships, where it came from, and its licence. Every file here is CC0 1.0. `test/wave-crossing.test.js` fails if a file under `src/ui/wave/` is missing from this table, has a different byte count, or is over 60 KB.

All files are mono MP3, 44.1 kHz, 96 kb/s, with leading silence trimmed and metadata stripped. Loudness was set by a fixed gain toward -18 LUFS integrated, capped so the true peak stays at or below -1 dBFS (measured with ffmpeg `ebur128=peak=true`). Clips too short for LUFS gating (step, chime) are set by peak: the step at -12.4 dBFS to keep it soft, the chime capped at -1.4 dBFS.

| File | What it is | Source | Licence | Bytes | Length | Loudness | True peak | SHA-256 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `src/ui/wave/crossing/step.mp3` | Soft step for a move from one place in the house to another | Kenney, Interface Sounds 1.0, `drop_002.ogg` (sha256 `4ac4d1cef7e93696…`), from https://opengameart.org/sites/default/files/kenney_interfaceSounds.zip (page: https://opengameart.org/content/interface-sounds, also https://kenney.nl/assets/interface-sounds) | CC0 1.0 | 3178 | 0.19 s | n/a (peak-set) | -12.4 dBFS | `b3386f6c6f2761bb54fef74b88c59aea043a462c90947d2bccdf7a01c5825809` |
| `src/ui/wave/crossing/chime.mp3` | Banner chime | Kenney, Interface Sounds 1.0, `glass_001.ogg` (sha256 `183eebee20eb0a53…`), same pack and URL as above, with a short room echo; trailing silence trimmed | CC0 1.0 | 3805 | 0.25 s | n/a (peak-capped) | -1.4 dBFS | `72a2364e5d182a3b7c9825b878f08f24bb752e435235b7cc33a93531b427ad13` |
| `src/ui/wave/crossing/door.mp3` | Door air on the way back into the house | Original, synthesized for this repo with ffmpeg 9.0.2 from generated noise (command below); no third-party material | CC0 1.0: dedicated to the public domain by the repo owner | 6940 | 0.50 s | -18.6 LUFS | -4.5 dBFS | `d7d22a97ff51b94aa73ae341fc78b7182611a87e2189008bdb75d094b95aa0d2` |
| `src/ui/wave/crossing/pad.mp3` | Short warm pad (F major 9) under a crossing into the house | Original, synthesized for this repo with ffmpeg 9.0.2 from generated sine partials (command below); no third-party material | CC0 1.0: dedicated to the public domain by the repo owner | 23867 | 1.92 s | -18.7 LUFS | -3.9 dBFS | `ffc26f1b3f2d700604c190f80549b400e0906062216d58753ad20fb494f7d0e2` |

The Kenney pack's own `License.txt` reads: "License: (Creative Commons Zero, CC0) http://creativecommons.org/publicdomain/zero/1.0/ This content is free to use in personal, educational and commercial projects." Credit is optional; it is given here anyway.

**CC0 dedication for `door.mp3` and `pad.mp3`.** To the extent possible under law, the owner of this repository waives all copyright and related or neighbouring rights to these two files under Creative Commons Zero 1.0 Universal (https://creativecommons.org/publicdomain/zero/1.0/). They were made from scratch with the commands below.

## How the files were made

```sh
# pad: seven slightly detuned partials of F major 9, soft attack, lowpass, small room echo
ffmpeg -f lavfi -i "aevalsrc='(sin(2*PI*174.61*t)+0.9*sin(2*PI*220.4*t)+0.8*sin(2*PI*261.3*t)+0.6*sin(2*PI*329.9*t)+0.45*sin(2*PI*391.7*t)+0.25*sin(2*PI*349.5*t)+0.2*sin(2*PI*440.6*t))*pow(min(1,t/0.22),2)*exp(-max(0,t-0.3)*2.4)/4:s=48000:d=1.8'" \
  -af "lowpass=f=1900,aecho=0.8:0.6:47|89|143:0.22|0.14|0.08,afade=t=out:st=1.45:d=0.35" pad.wav
# door: pink noise through a wide band around 900 Hz, swelling for 180 ms then falling away
ffmpeg -f lavfi -i "anoisesrc=color=pink:d=0.55:a=0.6:s=48000:seed=7" \
  -af "highpass=f=180,lowpass=f=2400,bandpass=f=900:width_type=o:w=2.2,volume='if(lt(t,0.18),pow(t/0.18,2),exp(-(t-0.18)*8))':eval=frame,afade=t=out:st=0.45:d=0.1" door.wav
ffmpeg -i drop_002.ogg -ac 1 -ar 48000 step.wav
ffmpeg -i glass_001.ogg -ac 1 -ar 48000 -af "aecho=0.8:0.5:60|120:0.15|0.08" chime.wav
# door, pad: trim the start, set gain (dB: door 14.9, pad 5.7), encode
ffmpeg -i NAME.wav -af "silenceremove=start_periods=1:start_threshold=-60dB,volume=GAINdB" \
  -ac 1 -ar 44100 -c:a libmp3lame -b:a 96k -map_metadata -1 NAME.mp3
# chime and step: trim both ends, set gain (dB: chime 8.0, step -10.9), encode
ffmpeg -i NAME.wav -af "silenceremove=start_periods=1:start_threshold=-60dB,areverse,silenceremove=start_periods=1:start_threshold=-60dB,areverse,volume=GAINdB" \
  -ac 1 -ar 44100 -c:a libmp3lame -b:a 96k -map_metadata -1 NAME.mp3
```

At runtime the room plays these through one Web Audio master gain of 0.25, after the first trusted key or pointer press, only with the matching setting on (`sound` for step, door and chime; `music` for the pad; both off by default), never in a hidden tab, and never in work mode. Step, door and pad also need a press in the last 1.5 s; one sound plays per move (arriving home: the pad with Music on, else the door).
