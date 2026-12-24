---
name: dictaphone-image
description: Show the owner a picture on their dictaphone (128x64 one-bit screen) - a screenshot, screen preview, chart or gif from this VM. Use when the owner asks to send or show an image on the dictaphone, or when they work from the dictaphone and the result is visual.
---

Send the file right before the reply it belongs to:

```sh
sh "${CLAUDE_SKILL_DIR}/send-image.sh" /path/to/image.png
```

- It takes a png, jpg or gif up to 5 MB. The worker scales it to 128x64 and makes it black and white, so crop to what matters and avoid small text. A gif plays as an animation.
- The owner opens it with View in the menu of this session, project chat or thread. Mention it in the reply in a few words; do not put a link or a markdown image there.
- Only the last picture of the session is kept, for a day. It is private: only the dictaphone can read it.
- While a question, a decision card or a permission request is open, the dictaphone shows its options instead of View.
- You cannot see the device: say "sent", not "shown". If the command fails, tell the owner the error; do not put the picture at a public address instead.
