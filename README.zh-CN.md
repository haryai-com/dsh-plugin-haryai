---
locale: zh-CN
---
# HaryAI for DeepSeek Harness

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 里通过 [HaryAI](https://haryai.com) 生成视频和图片：视频用 Seedance，图片用 Seedream 和 Nano Banana，价格低于官方价。直接让 agent 做视频或图片，文件会保存到当前会话的工作目录。

## 安装

```sh
dsh plugin --profile web add dsh-haryai
```

然后填写 key：打开 **设置**、**插件**、**dsh-haryai**，把 key 粘贴到 **apiKey**。key 在你的 [HaryAI 账户页](https://haryai.com/zh/dashboard)。也可以把它保存为 `HARYAI_API_KEY` 凭据，或者在启动 `dsh` 前设置这个环境变量。

## agent 能做什么

- `haryai_models` 列出你的 key 能用的模型，以及每个模型支持的分辨率、时长和尺寸。
- `generate_video` 生成一段视频，可以只用文字，也可以给首帧、尾帧或参考图（人物、产品、风格）。图片可以是工作目录里的文件，也可以是链接。
- `generate_image` 生成一张图片，也可以按你给的图片修改或参照。

可以这样说：“做一段 5 秒 720p 的视频，雨里的一只纸船，镜头贴着水面。”

一段视频要一到几分钟。没有特别说明时，视频是 5 秒、720p、16:9；给了图片时按图片的比例。默认的视频模型和图片模型可以在插件设置里指定，也可以在对话里直接说用哪个。

## 对话模型

DeepSeek 等 HaryAI 上的对话模型不需要插件：在 **设置**、**模型** 里点击 **添加模型提供商**，切换到 **自定义模型 API**，Provider ID 填写 `haryai`，地址填写 `https://api.haryai.com/v1`，协议选择 **OpenAI Chat Completions**，填写你的 key，再点击 **获取可用模型**。

## 价格

视频和图片从 HaryAI 余额扣费，价格见 [haryai.com/zh/pricing](https://haryai.com/zh/pricing)。失败或被拒绝的任务不收费。

## 要求

DeepSeek Harness 0.2，Node 22.19 或更高版本。

## 许可

MIT
