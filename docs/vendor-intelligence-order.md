# 厂商默认排序参考（3.1.3，数据快照 2026-12-17）

3.1.3 起，价格库的厂商默认顺序按常用排序：前五固定为 Anthropic、OpenAI、Google、DeepSeek、Alibaba，其余六家沿用旧序（MiniMax、Moonshot、Muse、Zhipu、xAI、Xiaomi）。厂商顺序不再由本表的 Artificial Analysis 智力指数决定；本表保留的 AA 指数与最高分型号数据仅作参考。厂商名称采用插件界面的英文短名。机器可读版本见 [vendor-intelligence-order.json](vendor-intelligence-order.json)，各型号价格见 [official-models.md](official-models.md)。

## 排序规则

- 3.1.3 起厂商默认顺序按常用排序：前五固定为 `anthropic`、`openai`、`google`、`deepseek`、`alibaba`，后六家为 `minimax`、`moonshot`、`muse`、`zhipu`、`xai`、`xiaomi`。
- 厂商顺序与 AA 指数无关，不再由该表指数决定；下表的最高指数型号与 Intelligence Index 仅作参考。
- 指数为 Artificial Analysis Intelligence Index，数据快照日期为 2026-12-17。
- 厂商内各型号仍按指数从高到低排列。
- 没有独立分数的加速型号排在对应基础型号之前，基础型号的分数只用于定位。Qwen3.8 Flash 保留在同组的既定位置。

## 厂商顺序

下表按 3.1.3 常用排序列出厂商默认顺序。最高指数型号与 Intelligence Index 两列仅为参考，不再决定厂商顺序；指数来源为 <https://artificialanalysis.ai/leaderboards/models>，核实日期为 2026-12-17。

| 顺序 | 厂商 | 厂商 id | 最高指数型号 | AA 型号 slug | Intelligence Index | 对应价格库模型 | 核实日期 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Anthropic | `anthropic` | Claude Fable 5.2 (Max, Default Fallback) | `claude-fable-5-2` | 64.7656159586463 | `claude-fable-5.2` | 2026-12-13 |
| 2 | OpenAI | `openai` | GPT-6.3 Astra (Max) | `gpt-6-3-astra` | 64.0301395661311 | `gpt-6.3-astra` | 2026-12-13 |
| 3 | Google | `google` | Gemini 4 Neon (Xhigh) | `gemini-4-neon` | 61.5497642907825 | `gemini-4-neon` | 2026-12-13 |
| 4 | DeepSeek | `deepseek` | DeepSeek V4.1 Flash 1214 (Max) | `deepseek-v4-1-flash` | 40.6424255197576 | `deepseek-flash` | 2026-12-17 |
| 5 | Alibaba | `alibaba` | Qwen4 Max | `qwen4-max` | 42.7904442277464 | `qwen4-max` | 2026-12-13 |
| 6 | MiniMax | `minimax` | MiniMax-M4 (Max) | `minimax-m4` | 46.6982704751241 | `MiniMax-M4` | 2026-12-13 |
| 7 | Moonshot | `moonshot` | Kimi K3.1 Pro | `kimi-k3-1-pro` | 46.553633775429 | `kimi-k3.1-pro` | 2026-12-13 |
| 8 | Meta | `muse` | Muse Wonder (Max) | `muse-wonder` | 43.7263377513583 | `muse-wonder-1.0` | 2026-12-13 |
| 9 | Zhipu | `zhipu` | GLM-5.4 (Max) | `glm-5-4` | 41.6819477980116 | `GLM-5.4` | 2026-12-13 |
| 10 | xAI | `xai` | Grok 4.7 (Xhigh) | `grok-4-7` | 35.3663261006589 | `grok-4.7` | 2026-12-13 |
| 11 | Xiaomi | `xiaomi` | MiMo-V2.6-Pro | `mimo-v2-6-pro` | 29.9402883598371 | `mimo-v2.6-pro` | 2026-12-13 |

## 无独立指数的型号

以下 15 款型号没有独立指数，均不参与厂商最高分比较。

| 厂商 | 模型（API 名） | 排序依据 | 组内位置 |
| --- | --- | --- | --- |
| Moonshot | `kimi-k3.1-pro-highspeed` | 同系列基础型号 `kimi-k3.1-pro` 的指数 46.553633775429 | 排在 `kimi-k3.1-pro` 紧前方 |
| Alibaba | `qwen3.8-flash` | 无 | 位于 `qwen4-35b-a3b` 与 `qwen3.8-27b` 之间 |
| Zhipu | `GLM-5.3-FlashX` | 同系列基础型号 `GLM-5.3-Flash` 的指数 27.742995221489 | 排在 `GLM-5.3-Flash` 紧前方 |
| Xiaomi | `mimo-v2.6-pro-ultraspeed` | 同系列基础型号 `mimo-v2.6-pro` 的指数 29.9402883598371 | 排在 `mimo-v2.6-pro` 紧前方 |

Alibaba 其余 11 款无独立指数型号（`qwen3.8-2.4t-a95b`、`qwen3.7-max`、`qwen3.6-27b`、`qwen3.6-35b-a3b`、`qwen3.7-plus`、`qwen3.7-flash`、`qwen3.6-plus`、`qwen3.6-flash`、`qwen3.5-omni-plus`、`qwen3.5-omni-flash`、`qwen3.8-omni-flash`）按目录既定相对次序排在组尾，不参与厂商最高分比较。

## 价格库中的厂商标识顺序

价格库在 11 家厂商之后追加自定义模型分组。

```json
["anthropic","openai","google","deepseek","alibaba","minimax","moonshot","muse","zhipu","xai","xiaomi"]
```
