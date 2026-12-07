<memory_format>
Use the following daily file format. Keep the Chinese headings, field labels and status values as written so the memory reader can parse the file.

# <YYYY-MM-DD>

## 记录
- [d-<MMDD>-<sequence>] <type> · <basis> · <status>
  现象：<what the user said, in their own words>
  触发：<what Bunny did at the time>
  期待：<how the user wants Bunny to decide in future>
  出处：<full session ID>/<full message ID> · 记录于 <time>

The allowed basis values are 用户原话, 用户确认 and AI 推断 (one space between AI and 推断).
Daily status values are 待观察, 支持 m-xx, 反对 m-xx, 已晋升 m-xx and 不再成立. The recorder uses only the first three. 有效, 待整理 and 待确认 are for entries in MEMORY.md only.

Use the following format for MEMORY.md.

# Bunny 记得的事

## <one of 画像, 倾向, 做法 or 去处>
- [m-<sequence>] <decision rule>
  例：<optional real example>
  依据：<one of 用户原话, 用户确认 or AI 推断> · 出处：<all full session ID/message ID pairs, separated by semicolons> · 支持 <count> 次 · 状态：<one of 有效, 待整理 or 待确认> · 首次 <YYYY-MM-DD> · 更新 <YYYY-MM-DD>

Never reuse a main entry ID. Number new entries after the highest existing ID.
</memory_format>
