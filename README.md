---
translations:
  zh-CN: README.zh-CN.md
---
# HaryAI for DeepSeek Harness

Make videos and images inside [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) with [HaryAI](https://haryai.com): Seedance for video, Seedream and Nano Banana for images, below the official price. Ask the agent for a video or a picture and the file lands in your session's workspace.

## Install

In Harness, open **Plugins**, choose **Add plugin**, enter `dsh-haryai` and **Install**. Or from a terminal:

```sh
dsh plugin --profile web add dsh-haryai
```

If you already added HaryAI as a model provider (below), the plugin uses that key and there is nothing else to set. Otherwise paste your key into the plugin's **apiKey** setting, or set `HARYAI_API_KEY` before starting `dsh`. Your key is on your [HaryAI account page](https://haryai.com/en/dashboard). Step by step with screenshots: [haryai.com/en/docs/deepseek-harness](https://haryai.com/en/docs/deepseek-harness).

## What the agent can do

- `haryai_models` lists the models your key can use, with the resolutions, clip lengths and sizes each one takes.
- `generate_video` makes one video from a prompt, a first and last frame, or reference images (a character, a product, a style). Images can be files in the workspace or links.
- `generate_image` makes one image from a prompt, or edits and follows the images you give it.

Try: "Make a 5 second 720p video of a paper boat in the rain, camera low on the water."

A video takes one to several minutes. Unless you say otherwise, it is 5 seconds at 720p, 16:9 (or the shape of your image when you give one). Set a default video or image model in the plugin's settings, or name one in the chat.

## Chat models

DeepSeek and the other chat models on HaryAI need no plugin: in **Settings**, **Models**, choose **Add model provider**, switch to **Custom model API**, and enter the Provider ID `haryai`, the address `https://api.haryai.com/v1`, the protocol **OpenAI Chat Completions** and your key; then **Fetch available models**.

## Prices

Videos and images are paid from your HaryAI balance. Prices: [haryai.com/en/pricing](https://haryai.com/en/pricing). A failed or refused task is not charged.

## Requirements

DeepSeek Harness 0.2. Node 22.19 or later.

## License

MIT

This project authorizes [DSH Plugin](https://dsh-plugin.org/) to list this repository and display its plugin information.
