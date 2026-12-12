---
locale: zh-CN
---
# HaryAI for DeepSeek Harness

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 里以低于官方价的价格使用 [HaryAI](https://haryai.com) 的对话模型，还能在对话里生成视频、图片和音频。插件会把 HaryAI 加进 Harness 的模型列表，并给 agent 加上生成视频、图片和音频的工具，全部使用你的 HaryAI key。

## 安装

在 Harness 里打开 **插件**，点击 **添加插件**，输入 `dsh-haryai`，点击 **安装**，再点击 **立即启用**。也可以在终端里运行：

```sh
dsh plugin --profile web add dsh-haryai
```

然后打开 **设置**、**模型**，在 **HaryAI** 上点击 **编辑**，粘贴 key 后点击 **保存**。key 在你的 [HaryAI 账户页](https://haryai.com/zh/dashboard)。在输入框下方的模型菜单里选择一个 HaryAI 的模型，需要视频、图片或音频时直接告诉它。带截图的完整步骤：[haryai.com/zh/docs/deepseek-harness](https://haryai.com/zh/docs/deepseek-harness)。

## agent 能做什么

- `haryai_models` 列出你的 key 能用的模型，以及每个模型支持的分辨率、时长和尺寸。
- `generate_video` 生成一段视频，可以只用文字，也可以给首帧、尾帧或参考图（人物、产品、风格）。图片可以是工作目录里的文件，也可以是链接。
- `generate_image` 生成一张图片，也可以按你给的图片修改或参照。
- `generate_audio` 用文字生成人声、音效和音乐合在一条音轨里，可以用你给的声音（录音或预置音色），也可以照着一张图片配声音；给一段视频配声音；把视频里的中文或英文对白翻译成 30 种语言并重新配音，附带字幕；或者把一段录音拆成人声、音效、音乐等分轨。

可以这样说：“做一段 5 秒 720p 的视频，雨里的一只纸船，镜头贴着水面。”或者：“把 talk.mp4 翻译成日语配音。”

一段视频要一到几分钟。没有特别说明时，视频是 5 秒、720p、16:9；给了图片时按图片的比例。音频几秒到几分钟就能生成，翻译配音的耗时和视频时长差不多。默认的视频、图片和音频模型可以在插件设置里指定，也可以在对话里直接说用哪个。

## 对话模型

HaryAI 的对话模型列在 **设置**、**模型** 的 HaryAI 下面。HaryAI 上架新模型后，在 HaryAI 卡片上点击 **获取可用模型** 就能加进来。

## 价格

对话按你的 HaryAI 套餐或余额计费，视频、图片和音频从余额扣费（音频按生成的秒数计费），价格见 [haryai.com/zh/pricing](https://haryai.com/zh/pricing)。失败或被拒绝的任务不收费。

## 要求

DeepSeek Harness 0.2，Node 22.19 或更高版本。

## 许可

MIT
