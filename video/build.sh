#!/usr/bin/env bash
# Assemble the Xanpad demo video: Ken-Burns zoompan segments + Piper narration.
# Same method as Tavern Finance (video/build.sh there). Segment length =
# narration duration + 0.9s (0.4s lead + 0.5s tail). All on-screen numbers
# are the real live Onyx v2 values.
set -euo pipefail
cd "$(dirname "$0")"

# ---- prep: crop the short pages to their content, pad to 1920x1080 ----
ffmpeg -y -v error -i live-activity.png -vf "crop=1920:560:0:0,pad=1920:1080:0:0:black" seg-activity.png
ffmpeg -y -v error -i gnoweb-registry.png -vf "crop=1920:700:0:0,pad=1920:1080:0:0:white" seg-gnoweb.png

# segments: image | narration wav | zoom (in|out)
SEGS=(
  "card-title.png narr-title.wav in"
  "live-home.png narr-home.wav out"
  "live-xan-modal.png narr-xan.wav in"
  "live-k-modal.png narr-k.wav out"
  "card-buy.png narr-buy.wav in"
  "seg-activity.png narr-activity.wav out"
  "live-launch-form.png narr-launch.wav in"
  "seg-gnoweb.png narr-gnoweb.wav out"
  "card-closing.png narr-close.wav in"
)

i=0
: > concat.txt
: > offsets.txt
start_ms=0
for spec in "${SEGS[@]}"; do
  set -- $spec
  img=$1; narr=$2; dir=$3
  ndur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$narr")
  dur=$(python3 -c "print(round(float('$ndur') + 0.9, 3))")
  frames=$(python3 -c "print(int(float('$dur')*25))")
  if [ "$dir" = "in" ]; then
    z="min(1+0.0012*on,1.12)"
  else
    z="max(1.12-0.0012*on,1.0)"
  fi
  echo "seg$i: $img ($dur s, narr $ndur s) start ${start_ms}ms"
  ffmpeg -y -v error -loop 1 -framerate 25 -i "$img" \
    -vf "zoompan=z='$z':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=$frames:s=1920x1080:fps=25,format=yuv420p" \
    -t "$dur" -c:v libx264 -preset medium -crf 20 "seg$i.mp4"
  echo "file 'seg$i.mp4'" >> concat.txt
  echo "$((start_ms + 400))" >> offsets.txt
  start_ms=$(python3 -c "print(int($start_ms + float('$dur')*1000))")
  i=$((i+1))
done
total=$(python3 -c "print(round($start_ms/1000, 3))")
echo "total duration: ${total}s"

ffmpeg -y -v error -f concat -safe 0 -i concat.txt -c copy video-silent.mp4

# narration mix: chunk offsets from offsets.txt (segment start + 400ms lead)
python3 - offsets.txt <<'EOF' > mix_filter.txt
import sys
offs = [int(l.strip()) for l in open(sys.argv[1]) if l.strip()]
parts = []
for i, o in enumerate(offs):
    parts.append(f"[{i}:a]adelay={o}|{o}[a{i}]")
amix = "".join(f"[a{i}]" for i in range(len(offs)))
parts.append(f"{amix}amix=inputs={len(offs)}:normalize=0[aout]")
print(";".join(parts))
EOF
inputs=$(python3 -c "print(' '.join(f'-i narr-{n}.wav' for n in ['title','home','xan','k','buy','activity','launch','gnoweb','close']))")
# shellcheck disable=SC2086
ffmpeg -y -v error $inputs \
  -filter_complex "$(cat mix_filter.txt)" \
  -map "[aout]" -c:a pcm_s16le narration-mix.wav

ffmpeg -y -v error -i video-silent.mp4 -i narration-mix.wav \
  -map 0:v -map 1:a -c:v copy -c:a aac -b:a 128k -movflags +faststart \
  -t "$total" ../docs/demo-video.mp4

ffprobe -v error -show_entries format=duration,size -show_entries stream=codec_name,width,height,r_frame_rate \
  -of default=noprint_wrappers=1 ../docs/demo-video.mp4
ls -la ../docs/demo-video.mp4
