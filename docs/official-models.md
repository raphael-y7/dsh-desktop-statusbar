# 官方模型价格参考（3.1.3，数据快照 2026-12-20）

本表列出插件 3.1.3 的默认单价和厂商公布的额外计价条件，覆盖 11 家厂商共 49 款模型。厂商名称采用插件界面的英文短名。厂商顺序按常用排序（前五固定为 Anthropic、OpenAI、Google、DeepSeek、Alibaba，其余沿用旧序），厂商内顺序仍按 AA 指数/既有规则。机器可读版本见 [official-models.json](official-models.json)，厂商默认排序参考见 [vendor-intelligence-order.md](vendor-intelligence-order.md)。

## 读表说明

- 价格单位为每百万 tokens，币种按各行标注，原币照录，不做汇率换算。
- input 为缓存未命中的输入价，cacheRead 为缓存命中价，cacheWrite 为缓存写入价，output 为输出价。
- `—` 表示该字段没有可用单价，插件不对该项自动计费。
- 个别型号 `—` 的原因写在备注或厂商说明里。
- 档位为「常规」的行是插件默认采用的单档价；阶梯/多模态模型按备注里的默认档取一个档。峰谷两档的型号按峰时与谷时各列一行，错峰价见谷时行。
- 超长上下文行和备注里的批量折扣、加速倍率、其他缓存时长仅供查阅。阶梯价按表中备注默认档，插件默认使用表中常规价或峰谷价，不按上下文长度自动切换价格。
- 核实日期是该行价格在官方页面核对的日期。本目录数据的快照日期为 2026-12-20。
- 标注「推定」的字段依据同价声明换算，具体依据见该行备注。
- DeepSeek 在简体中文新装 / 人民币默认下沿用内嵌 CNY 参考价（不是下表 USD 原值按汇率折算）：`deepseek-flash` 峰时 2 / 0.04 / 0 / 8、谷时 1 / 0.02 / 0 / 4；`deepseek-v4-pro` 峰时 9 / 0.3 / 0 / 27、谷时 4.5 / 0.15 / 0 / 13.5（元/百万 tokens）。切到 USD 或按官网原币时使用下表官方 USD 价。

## 厂商汇总

| 顺序 | 厂商 | 厂商 id | 条目数 | 官方来源 |
| --- | --- | --- | --- | --- |
| 1 | Anthropic | `anthropic` | 5 | https://platform.claude.com/docs/en/about-claude/pricing |
| 2 | OpenAI | `openai` | 7 | https://platform.openai.com/docs/pricing |
| 3 | Google | `google` | 5 | https://ai.google.dev/gemini-api/docs/pricing |
| 4 | DeepSeek | `deepseek` | 2 | https://api-docs.deepseek.com/quick_start/pricing/ |
| 5 | Alibaba | `alibaba` | 16 | https://help.aliyun.com/zh/model-studio/model-pricing |
| 6 | MiniMax | `minimax` | 1 | https://platform.minimax.cn/docs/pricing/overview |
| 7 | Moonshot | `moonshot` | 3 | https://platform.moonshot.cn/docs/pricing |
| 8 | Meta | `muse` | 2 | https://dev.meta.ai/docs/pricing-rate-limits |
| 9 | Zhipu | `zhipu` | 4 | https://docs.bigmodel.cn/cn/guide/start/pricing |
| 10 | xAI | `xai` | 1 | https://docs.x.ai/docs/pricing |
| 11 | Xiaomi | `xiaomi` | 3 | https://mimo.mi.com/static/docs/price/pay-as-you-go.md |

## 1. Anthropic

官方来源为 <https://platform.claude.com/docs/en/about-claude/pricing>。保留条目为 5.5 代 opus/sonnet/haiku + fable 5.2/5.1，共 5 条。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `claude-fable-5.2` | 常规 | USD | 8 | 0.2 | 10 | 40 | cacheWrite 为官网所列的缓存写入价。非峰谷、单档价。 | 2026-11-10 | https://www.anthropic.com/pricing |
| `claude-opus-5.5` | 常规 | USD | 4 | 0.2 | 5 | 20 | 1h 写入 $8。 | 2026-11-04 | https://platform.claude.com/docs/en/about-claude/pricing |
| `claude-sonnet-5.5` | 常规 | USD | 2 | 0.1 | 2.5 | 10 | 1h 写入 $4。 | 2026-11-04 | https://platform.claude.com/docs/en/about-claude/pricing |
| `claude-fable-5.1` | 常规 | USD | 10 | 0.25 | 12.5 | 50 | cacheWrite 为 5m 写入价。1h 写入 $20。 | 2026-11-04 | https://platform.claude.com/docs/en/about-claude/pricing |
| `claude-haiku-5.5` | 常规 | USD | 0.1 | 0.01 | 0.125 | 0.5 | 按 prompt 长度分档，prompt 不超过 100k tokens 时按常规行计，超过 100k tokens 后整单按超长上下文行计。 | 2026-11-04 | https://platform.claude.com/docs/en/about-claude/pricing |
| `claude-haiku-5.5` | 超长上下文（>100k prompt tokens） | USD | 0.5 | 0.05 | 0.625 | 2.5 |  | 2026-11-04 | https://platform.claude.com/docs/en/about-claude/pricing |

## 2. OpenAI

官方来源为 <https://platform.openai.com/docs/pricing>。保留条目为 GPT-6.3 Astra、GPT-6.2 Astra/Sol、GPT-6 Astra、GPT-6.1 Sol/Terra、GPT-6 Luna，共 7 条。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `gpt-6.3-astra` | 常规 | USD | 8 | 0.4 | 10（推定） | 40 | input、cacheRead、output 取自官方发布页。cacheWrite 为推定值，官方发布页只说明该型号与 GPT-6.2 Astra 同价，没有对该字段单独报价。 | 2026-12-13 | https://openai.com/index/introducing-gpt-6-3-astra/ |
| `gpt-6.2-astra` | 常规 | USD | 8 | 0.4 | 10 | 40 | Standard 档、短上下文档价格。Batch/Flex 为 5 折，Fast 为 2x，Ultrafast 2027-02-28 前 3x、之后 6x。30m 缓存写入价。 | 2026-11-22 | https://platform.openai.com/docs/pricing |
| `gpt-6.2-sol` | 常规 | USD | 2 | 0.1 | 2.5 | 10 | Standard 档、短上下文档价格。Batch/Flex 为 5 折，Fast 为 2x，Ultrafast 2027-02-28 前 3x、之后 6x。30m 缓存写入价。 | 2026-11-22 | https://platform.openai.com/docs/pricing |
| `gpt-6-astra` | 常规 | USD | 10 | 1 | 12.5 | 50 | Standard 档、短上下文档价格。Batch/Flex 为 5 折，Fast 为 2x，Ultrafast 为 6x。30m 缓存写入价，12h 写入为 30m 的 2 倍。 | 2026-11-04 | https://platform.openai.com/docs/pricing |
| `gpt-6.1-sol` | 常规 | USD | 2 | 0.1 | 2.5 | 10 | Standard 档、短上下文档价格。Batch/Flex 为 5 折，Fast 为 2x，Ultrafast 为 6x。30m 缓存写入价，12h 写入为 30m 的 2 倍。 | 2026-11-04 | https://platform.openai.com/docs/pricing |
| `gpt-6.1-terra` | 常规 | USD | 1 | 0.05 | 1.25 | 5 | Standard 档、短上下文档价格。Batch/Flex 为 5 折，Fast 为 2x，Ultrafast 为 6x。30m 缓存写入价，12h 写入为 30m 的 2 倍。 | 2026-11-04 | https://platform.openai.com/docs/pricing |
| `gpt-6-luna` | 常规 | USD | 0.1 | 0.01 | 0.125 | 0.5 | Standard 档、短上下文档价格。Batch/Flex 为 5 折，Fast 为 2x，Ultrafast 为 6x。30m 缓存写入价，12h 写入为 30m 的 2 倍。 | 2026-11-04 | https://platform.openai.com/docs/pricing |

## 3. Google

官方来源为 <https://ai.google.dev/gemini-api/docs/pricing>。保留条目为 Gemini 4 Neon/Carbon、Gemini Helium、Gemini 4 Hydrogen/Argon，共 5 条。仅收录文本/对话类 token 计价模型。图像生成、TTS、Transcribe、Embedding、Robotics 等按张/按秒/按字符计价，未收录。缓存写入不计费，Google 只收缓存存储费，所以 cacheWrite 一列为 `—`。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `gemini-4-neon` | 常规 | USD | 3 | 0.15 | — | 15 |  | 2026-12-13 | https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-neon/ |
| `gemini-4-carbon` | 常规 | USD | 4 | 0.2 | — | 20 |  | 2026-12-13 | https://blog.google/innovation-and-ai/models-and-research/gemini-models/gemini-4-carbon-now-available/ |
| `gemini-helium` | 常规 | USD | 1.5 | 0.075 | — | 7.5 | 仅隐式缓存。 | 2026-12-20 | https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-helium/ |
| `gemini-4-hydrogen` | 常规 | USD | 1.5 | 0.075 | — | 7.5 |  | 2026-12-13 | https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-hydrogen/ |
| `gemini-4-argon` | 常规 | USD | 4 | 0.2 | — | 20 | 仅付费层（无免费额度）。仅支持隐式缓存。 | 2026-12-13 | https://blog.google/innovation-and-ai/models-and-research/gemini-models/introducing-gemini-4-argon/ |

## 4. DeepSeek

官方来源为 <https://api-docs.deepseek.com/quick_start/pricing/>。保留条目为 deepseek-flash、deepseek-v4-pro，共 2 条。

简体中文新装或人民币默认下，插件沿用内嵌 CNY 参考价（`deepseek-flash` 峰 2 / 0.04 / 0 / 8、谷 1 / 0.02 / 0 / 4；`deepseek-v4-pro` 峰 9 / 0.3 / 0 / 27、谷 4.5 / 0.15 / 0 / 13.5）；下表为官网 USD 原价，切到 USD 或按官网原币时使用。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `deepseek-flash` | 峰时 | USD | 0.3 | 0.006 | — | 1.2 | 官网只列 cache hit / cache miss / output 三项，无独立缓存写入价。错峰价为峰时价 50%。峰时为 UTC 周一至周五 01:00-04:00、06:00-10:00，中国法定节假日除外。本条同时覆盖别名 deepseek-v4.1-flash-1017、deepseek-v4.1-flash、deepseek-v41-flash。 | 2026-11-04 | https://api-docs.deepseek.com/quick_start/pricing/ |
| `deepseek-flash` | 谷时 | USD | 0.15 | 0.003 | — | 0.6 |  | 2026-11-04 | https://api-docs.deepseek.com/quick_start/pricing/ |
| `deepseek-v4-pro` | 峰时 | USD | 1.32 | 0.044 | — | 3.96 | 官网只列 cache hit / cache miss / output 三项，无独立缓存写入价。错峰价为峰时价 50%。峰时为 UTC 周一至周五 01:00-04:00、06:00-10:00，中国法定节假日除外。cache miss 输入价即 input。 | 2026-11-04 | https://api-docs.deepseek.com/quick_start/pricing/ |
| `deepseek-v4-pro` | 谷时 | USD | 0.66 | 0.022 | — | 1.98 |  | 2026-11-04 | https://api-docs.deepseek.com/quick_start/pricing/ |

## 5. Alibaba

官方来源为 <https://help.aliyun.com/zh/model-studio/model-pricing>。保留条目为 Qwen4-Max、qwen3.8-flash、qwen3.8-27b 及 13 条在售无下线公告的 Qwen 通用文本与全模态主模型，共 16 条。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `qwen4-max` | 常规 | CNY | 10 | 0.5 | 20 | 30 |  | 2026-12-13 | https://www.qianwenai.com/models/qwen4-max |
| `qwen3.8-max` | 常规 | CNY | 12 | 1.5 | 15 | 36 | 隐式缓存命中 1.5（显式命中 1.0），显式缓存创建 5m 档 15；Batch File 6/18。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-8-max |
| `qwen4-35b-a3b` | 常规 | CNY | 0.4 | 0.02 | 0.5 | 2.4 | 显式/隐式缓存命中均 0.02；显式缓存创建 5m 档 0.5，1h 档 0.8。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen4-35b-a3b |
| `qwen3.8-flash` | 常规 | CNY | 0.8 | — | — | 2.7 | 华北2（北京）。单次请求输入 0<Token≤1M。非思考与思考模式同价。上下文缓存“享有折扣”但未公布具体单价。Batch 调用的输入输出均按 50% 计费。 | 2026-11-04 | https://help.aliyun.com/zh/model-studio/model-pricing |
| `qwen3.8-27b` | 常规 | CNY | 3 | — | — | 12 | 华北2（北京）。单次请求输入 0<Token≤1M。新加坡/国际地域的输入为 3.646、输出为 21.875（元/百万 tokens）。上下文缓存折扣未公布单价。 | 2026-11-04 | https://help.aliyun.com/zh/model-studio/model-pricing |
| `qwen3.8-2.4t-a95b` | 常规 | CNY | 12 | 1.5 | 15 | 36 | 隐式缓存命中 1.5（显式命中 1.0），显式缓存创建 15；仅文本输入。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-8-2-4t-a95b |
| `qwen3.7-max` | 常规 | CNY | 12 | 2.4 | 15 | 36 | 隐式缓存命中 2.4（显式命中 1.2），显式缓存创建 15；未列入下线计划。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-7-max |
| `qwen3.6-27b` | 常规 | CNY | 3 | — | — | 18 | 不支持缓存；仅 0<Token≤256K 单档。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-6-27b |
| `qwen3.6-35b-a3b` | 常规 | CNY | 1.8 | — | — | 10.8 | 不支持缓存；仅 0<Token≤256K 单档。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-6-35b-a3b |
| `qwen3.7-plus` | 常规 | CNY | 2 | 0.4 | 2.5 | 8 | 默认取 0<Token≤256K 档（显式命中 0.2）；256K<Token≤1M 档 6/1.2/7.5/24（显式命中 0.6）。非思考/思考同价；限时 8 折活动价未计入。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-7-plus |
| `qwen3.7-flash` | 常规 | CNY | 0.6 | 0.12 | 0.75 | 2.4 | 默认取 32K<Token≤256K 档（显式命中 0.06）；0<Token≤32K 档 0.2/0.04/0.25/0.8（显式命中 0.02），256K<Token≤1M 档 1.2/0.24/1.5/4.8（显式命中 0.12）。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-7-flash |
| `qwen3.6-plus` | 常规 | CNY | 2 | 0.2 | 2.5 | 12 | 默认取 0<Token≤256K 档；256K<Token≤1M 档 8/0.8/10/48。仅显式缓存。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-6-plus |
| `qwen3.6-flash` | 常规 | CNY | 1.2 | 0.12 | 1.5 | 7.2 | 默认取 0<Token≤256K 档；256K<Token≤1M 档 4.8/0.48/6/28.8。仅显式缓存。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-6-flash |
| `qwen3.5-omni-plus` | 常规 | CNY | 7 | — | — | 40 | 默认取文本/图片/视频输入 7、文本输出 40；音频输入 53，文本+音频输出 213；不支持缓存；上下文 256K。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-5-omni-plus |
| `qwen3.5-omni-flash` | 常规 | CNY | 2.2 | — | — | 13.3 | 默认取文本/图片/视频输入 2.2、文本输出 13.3；音频输入 18，文本+音频输出 72；不支持缓存；上下文 256K。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-5-omni-flash |
| `qwen3.8-omni-flash` | 常规 | CNY | 0.8 | 0.1 | — | 2.7 | 输入文本/音频/图片/视频→仅文本；仅隐式缓存，命中 0.1；不支持显式缓存。音频输入按 7 token/秒计。 | 2026-12-17 | https://platform.qianwenai.com/docs/models/qwen3-8-omni-flash |

## 6. MiniMax

官方来源为 <https://platform.minimax.cn/docs/pricing/overview>。保留条目为 MiniMax-M4，共 1 条。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `MiniMax-M4` | 常规 | CNY | 5 | 0.3 | — | 20 |  | 2026-12-13 | https://platform.minimax.cn/docs/pricing/overview |

## 7. Moonshot

官方来源为 <https://platform.moonshot.cn/docs/pricing>。保留条目为 K3.1 Pro（含 highspeed）、K3，共 3 条。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `kimi-k3.1-pro-highspeed` | 常规 | CNY | 26 | 1.3 | 26 | 136 | 5min TTL 写入 ¥26.00。1h TTL ¥52.00。 | 2026-11-04 | https://platform.moonshot.cn/docs/pricing |
| `kimi-k3.1-pro` | 常规 | CNY | 13 | 1.3 | 13 | 68 | cacheWrite 为 5min TTL 价。1h TTL 写入 ¥26.00。Batch API 为标准价 60%。 | 2026-11-04 | https://platform.moonshot.cn/docs/pricing |
| `kimi-k3` | 常规 | CNY | 20 | 2 | 20 | 100 | 5min TTL 写入 ¥20.00。1h TTL ¥40.00。Batch 60%。 | 2026-11-04 | https://platform.moonshot.cn/docs/pricing |

## 8. Meta

官方来源为 <https://dev.meta.ai/docs/pricing-rate-limits>。保留条目为 Muse Wonder 1.0、Muse Spark 1.3，共 2 条。Muse 是 Meta 的模型系列（Meta Model API / dev.meta.ai），不是独立厂商。Muse Image 按张 $0.01、Muse Voice Transcribe 按音频 $0.18/小时，未收录。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `muse-wonder-1.0` | 常规 | USD | 4 | 0.2 | — | 20 | Standard 模式。Muse Wonder 无 Contributor 模式。 | 2026-11-04 | https://dev.meta.ai/docs/pricing-rate-limits |
| `muse-spark-1.3` | 常规 | USD | 1.25 | 0.15 | — | 4.25 | Standard 模式。 | 2026-11-04 | https://dev.meta.ai/docs/pricing-rate-limits |

## 9. Zhipu

官方来源为 <https://docs.bigmodel.cn/cn/guide/start/pricing>。保留条目为 GLM-5.4、GLM-5.3、GLM-5.3-FlashX、GLM-5.3-Flash，共 4 条。价格为官网“元/百万 Tokens”。图片/视频/语音/向量模型按次或按字符计价，未收录。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `GLM-5.4` | 常规 | CNY | 8 | 2 | — | 28 |  | 2026-12-13 | https://docs.bigmodel.cn/cn/guide/start/pricing |
| `GLM-5.3` | 常规 | CNY | 8 | 2 | 0 | 28 | 缓存存储限时免费。上下文 1M。 | 2026-11-04 | https://docs.bigmodel.cn/cn/guide/start/pricing |
| `GLM-5.3-FlashX` | 常规 | CNY | 2 | 0.57 | 0 | 7 | 缓存存储限时免费。支持图片/视频/文件/文本输入。 | 2026-11-04 | https://docs.bigmodel.cn/cn/guide/start/pricing |
| `GLM-5.3-Flash` | 常规 | CNY | 0.8 | 0.23 | 0 | 2.8 | 缓存存储限时免费。支持图片/视频/文件/文本输入。 | 2026-11-04 | https://docs.bigmodel.cn/cn/guide/start/pricing |

## 10. xAI

官方来源为 <https://docs.x.ai/docs/pricing>。保留条目为 Grok 4.7，共 1 条。仅收录 Text API 文本模型。Imagine/Voice/Tools 按张、按秒、按次计价，未收录。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `grok-4.7` | 常规 | USD | 2 | 0.5 | — | 6 | 短上下文价适用于 prompt 小于 200k tokens 的请求，prompt 达到 200k tokens 时整单按超长上下文行计费。缓存写入不收费。Batch 8 折。Priority 2x。US 区域端点 1.1x。上下文 500k。 | 2026-11-04 | https://docs.x.ai/docs/pricing |
| `grok-4.7` | 超长上下文（prompt >= 200k tokens） | USD | 4 | 1 | — | 12 |  | 2026-11-04 | https://docs.x.ai/docs/pricing |

## 11. Xiaomi

官方来源为 <https://mimo.mi.com/static/docs/price/pay-as-you-go.md>。保留条目为 MiMo-V2.6 Pro/Flash/Pro-Ultraspeed，共 3 条。mimo-v2.5-pro / mimo-v2.5 已于 2026-10-21 下线，未收录。Batch API 为实时价 50%。

| 模型（API 名） | 档位 | 币种 | input | cacheRead | cacheWrite | output | 备注 | 核实日期 | 来源 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `mimo-v2.6-pro-ultraspeed` | 常规 | CNY | 30 | 0.25 | 0 | 60 | 国内人民币价。不支持 Batch API。海外美元价为 $4.35 / $0.036 / $8.7。 | 2026-11-04 | https://mimo.mi.com/static/docs/price/pay-as-you-go.md |
| `mimo-v2.6-pro` | 常规 | CNY | 3 | 0.025 | 0 | 6 | 国内人民币价。缓存写入限时免费。海外美元价为 $0.435 / $0.0036 / $0.87。 | 2026-11-04 | https://mimo.mi.com/static/docs/price/pay-as-you-go.md |
| `mimo-v2.6-flash` | 常规 | CNY | 1 | 0.02 | 0 | 2 | 国内人民币价。海外美元价为 $0.14 / $0.0028 / $0.28。 | 2026-11-04 | https://mimo.mi.com/static/docs/price/pay-as-you-go.md |

## 来源说明

- 各行来源列是该型号价格的官方页面，与厂商汇总里的厂商官方来源可能不同。
