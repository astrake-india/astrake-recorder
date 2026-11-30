# `/product-video` Quality Evaluation Rubric

Verify every item below before delivering a final video to the user.

## Story & Framing
1. Does the opening 3 seconds hook with a concrete question, product tension, metric, or visual reveal readable with sound muted?
2. Does the closing CTA or takeaway directly resolve the promise made in Scene 1?
3. Are every UI screen, stat, code snippet, and quote verified against real captures, repository files, or user-provided sources?
4. Is the total runtime within the mode budget (`15–45s` for `ad`, `60–75s` target / `<=120s` cap for `demo`, `walkthrough`, `presentation`, `showcase`)?

## Visual Craft & Motion
5. Does every conceptual/showcase frame fill `60–85%` of the safe area cleanly without looking like a flat bullet-point slide deck?
6. Is all text strictly above the bottom caption band (`y < 80%` height) with crisp WCAG contrast and `1–4` word scannable callouts?
7. Do software `capture:` beats show sharp 60fps spring-camera focus and clean UI states free of errors, overlapping modals, or dead stalls?
8. Were normalized assets in `media/` visually inspected for crispness and logged with credit in `work/media-sources.json`?

## Audio, QA, Publish Pack & Review
9. Did `astrake-recorder qa` pass **`13/13`** (`dimensions`, `fps`, `audio_stream`, `av_sync`, `duration_cap`, `loudness_lufs`, `true_peak`, `black_frames`, `motion_liveliness`, `stage_layout_contrast`, `narration_overlap`, `tail_hold_ratio`, `action_sync_drift`)?
10. Were `work/qa/contact.jpg` and `work/qa/opening.jpg` visually inspected after the final render?
11. Were multi-speaker turns, browser-captured app audio/speech, dual-script `|| spoken:` overrides, and custom `## Pronunciation` overrides verified collision-free in `work/audio-schedule.json`?
12. Were `work/youtube-chapters.txt` and `work/thumbnail.png` (`< 2 MB`, `1280x720`, when `--thumbnail` / `publish-pack` is requested) inspected and verified?
13. Were all comments pinned in `astrake-recorder review` addressed and acknowledged before final export?
