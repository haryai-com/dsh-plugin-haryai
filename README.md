---
translations:
  zh-CN: README.zh-CN.md
---
# HaryAI for DeepSeek Harness

HaryAI's chat models in [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness), below the official price, plus videos, images and audio made in the chat through [HaryAI](https://haryai.com). The plugin adds HaryAI to Harness's model list and gives the agent tools to make videos, images and audio, all on your HaryAI key.

## Install

In Harness, open **Plugins**, choose **Add plugin**, enter `dsh-haryai`, **Install**, then **Enable now**. Or from a terminal:

```sh
dsh plugin --profile web add dsh-haryai
```

Then open **Settings**, **Models**, click **Edit** on **HaryAI**, paste your key and **Save**. Your key is on your [HaryAI account page](https://haryai.com/en/dashboard). Pick a HaryAI model in the model menu under the message box, and ask for a video, an image or audio whenever you want it. Step by step with screenshots: [haryai.com/en/docs/deepseek-harness](https://haryai.com/en/docs/deepseek-harness).

## What the agent can do

- `haryai_models` lists the models your key can use, with the resolutions, clip lengths and sizes each one takes.
- `generate_video` makes one video from a prompt, a first and last frame, or reference images (a character, a product, a style). Images can be files in the workspace or links.
- `generate_image` makes one image from a prompt, or edits and follows the images you give it.
- `generate_audio` makes speech, sound effects and music in one track from a prompt, in voices you give it (recordings or preset voices) or to fit an image; makes the sound for a video; dubs a video's Chinese or English speech into 30 languages, with subtitles; or splits a recording into separate tracks.

Try: "Make a 5 second 720p video of a paper boat in the rain, camera low on the water." Or: "Dub talk.mp4 into Japanese."

A video takes one to several minutes. Unless you say otherwise, it is 5 seconds at 720p, 16:9 (or the shape of your image when you give one). Audio takes seconds to a few minutes; a dubbing takes about as long as its video. Set a default video, image or audio model in the plugin's settings, or name one in the chat.

## Chat models

The models HaryAI sells for chat are listed under HaryAI in **Settings**, **Models**. When HaryAI adds one, click **Fetch available models** on the HaryAI card to pick it up.

## Prices

Chat follows your HaryAI plan or balance; videos, images and audio are paid from the balance (audio by the second of audio made). Prices: [haryai.com/en/pricing](https://haryai.com/en/pricing). A failed or refused task is not charged.

## Requirements

DeepSeek Harness 0.2. Node 22.19 or later.

## License

MIT

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
