# Illustrated chapter pilot

The existing Inspector clip job checks `tinsnips.animation_pilot` in the server configuration. An absent setting or an empty `input_ids` list leaves the planner unchanged. Use an isolated development configuration. Each ID is the exact card key, an `@`, and the packet version. Only hard reviews without screen media qualify. A changed packet needs its own plan.

```json
{
  "tinsnips": {
    "animation_pilot": {
      "input_ids": [],
      "folder": "/private/illustrations"
    }
  }
}
```

## Prepare the renderer

Run the server from the repository root on Linux x64 with a systemd user session and cgroup v2. Run `npm ci --prefix scripts/animated-chapter --ignore-scripts` once with the reviewed packages available. Use `--offline` for a populated cache. The separate lock pins GSAP, HyperFrames, the layout checker and ffprobe so rendering and timing checks use the reviewed versions. Normal installation skips this directory.

Set `HYPERFRAMES_BROWSER_PATH` to an installed Chrome Headless Shell executable. Use the existing `TINSNIPS_VOICE_COMMAND` and project ffmpeg. No browser installer or external assets are needed. Each render runs in a separate scope limited to 4 GiB, six CPU cores and four minutes. Missing tools, failed checks or an unavailable voice leave the written review and evidence in place.

## Prepare one input

Use a private subdirectory named by `encodeURIComponent(inputId)`. Keep it under operator control. Its scripts execute in the rendering browser. Never copy untrusted attachment code into it.

* Write `storyboard.md` as a Markdown table with one row per speech beat. Number rows from one. Each row contains a spoken line, the matching muted action and a citation into the attached evidence.
* Author `scene.svg` as an SVG fragment on the light 720 by 768 canvas in [scene.html](scene.html). Keep “Illustration” visible throughout. Label simulations explicitly. Use `data-axis` only on a group of evenly spaced tick values starting at zero.
* Write `timeline.js` against the paused GSAP timeline `tl`. Use `at(n)`, `dur(n)`, `show(selector,n)` and `hide(selector,n)` for the actual voice boundaries. Captions are provided by the player and a selectable MP4 track.
* Attach the original measurements and source notes as current text evidence. Keep them separate from the illustration. The checks compare visible and spoken numbers with opened evidence. A reviewer still needs to verify units, causality, simulation boundaries and comprehension at phone size.

Aim for 20–45 seconds. The complete film must fit within 90 seconds. Reopen the restricted `animation` attempt and its child `render` event in the [existing corpus](../../docs/features/snip-corpus.md). The displayed version joins these records to feedback. This pilot makes no acceptance decision.

The authoring conventions follow the reviewed animated-svg skill revision `3de812d90c94baa4f9761684f36c3c322f1fb38c`. No upstream setup scripts, fonts or drawings are installed.
