"""Burns a small "Simulated patient data" notice onto every shot that shows
patient names, in the bottom-left corner of the exported picture.

It goes on after the Matte export rather than in the Matte project because
Matte's zooms magnify text layers too, and a push-in would carry a corner
notice off the screen. Here it stays put whatever the camera does.

The shots come from edit/edl.json: the takes that show the waitlist, slates or
spreadsheet, and the stills taken over them. Back-to-back shots share one
notice, which fades in and out at the ends of each run.

Run from docs/video, between joining the Matte chunks and mixing the audio:
    python3 edit/add_notice.py out/picture.mp4 out/picture-notice.mp4
"""
import json, subprocess, sys, tempfile
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont

NAME_TAKES = {"s01-cold-open", "s05-slates", "s06-booking-order", "s07-waitlist", "s08-export"}
NAME_STILLS = {"Removal email"}
TEXT = "Simulated patient data"
INK = (23, 36, 71)  # the app's slateBlue-900
FADE = 0.4

src, dst = sys.argv[1], sys.argv[2]
edl = json.loads(Path("edit/edl.json").read_text())

spans = []
for it in edl["items"]:
    if it.get("take") not in NAME_TAKES and it.get("label") not in NAME_STILLS:
        continue
    start = it["start"]
    end = start + (it["duration"] if "duration" in it else it["src_out"] - it["src_in"])
    if spans and start - spans[-1][1] < 0.1:
        spans[-1][1] = end
    else:
        spans.append([start, end])
spans = [(a + 0.3, b - 0.1) for a, b in spans]

probe = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                        "stream=width,height", "-of", "csv=p=0", src],
                       capture_output=True, text=True, check=True).stdout.strip().split(",")
W, H = int(probe[0]), int(probe[1])
k = H / 1080  # sized for 1080p, scaled for 4K

font = ImageFont.truetype("/System/Library/Fonts/HelveticaNeue.ttc", round(24 * k), index=1)
pad_x, pad_y = round(18 * k), round(9 * k)
l, t, r, b = font.getbbox(TEXT)
pill = Image.new("RGBA", (r - l + 2 * pad_x, b - t + 2 * pad_y), (0, 0, 0, 0))
d = ImageDraw.Draw(pill)
d.rounded_rectangle((0, 0, pill.width - 1, pill.height - 1), pill.height // 2, fill=INK + (190,))
d.text((pad_x - l, pad_y - t), TEXT, font=font, fill=(255, 255, 255, 255))
x, y = round(28 * k), H - pill.height - round(26 * k)

with tempfile.TemporaryDirectory() as tmp:
    png = Path(tmp) / "notice.png"
    pill.save(png)
    inputs, chains, last = ["-i", src], [], "0:v"
    for n, (a, b) in enumerate(spans, start=1):
        inputs += ["-loop", "1", "-t", f"{b:.3f}", "-i", str(png)]
        chains.append(f"[{n}:v]format=rgba,fade=t=in:st={a:.3f}:d={FADE}:alpha=1,"
                      f"fade=t=out:st={b - FADE:.3f}:d={FADE}:alpha=1[n{n}]")
        chains.append(f"[{last}][n{n}]overlay={x}:{y}:enable='between(t,{a:.3f},{b:.3f})'[v{n}]")
        last = f"v{n}"
    subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", *inputs,
                    "-filter_complex", ";".join(chains), "-map", f"[{last}]",
                    "-c:v", "libx264", "-crf", "14", "-preset", "slow", "-pix_fmt", "yuv420p",
                    "-movflags", "+faststart", dst], check=True)
print(f"notice on {len(spans)} run(s): " + ", ".join(f"{a:.1f}-{b:.1f}s" for a, b in spans), f"({W}x{H})")
