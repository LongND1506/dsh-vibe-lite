# dsh-vibe-lite

Bản thay **nhẹ, không UI** cho plugin `dsh-mistral-vibe` (Mistral Vibe) trong DeepSeek Harness.

Plugin đăng ký đúng route cũ — **`mistral-vibe`** — nên model mặc định (`deepseek-v4-1-flash-1017`) và các Session đang dùng vẫn chạy sau khi cài. Patch của bundle tắt row `llm-mistral-vibe` của bản cũ, để hai bản không tranh nhau cùng một route. Không có trang Settings, không có `modelsJson` trong `cordis.patch.yml`; phần UI duy nhất là một pill hạn mức nhỏ dưới composer.

## Vì sao thay

| Bản cũ (1.8.5) | Bản này |
|---|---|
| Trang Settings riêng + danh sách model lưu trong `modelsJson`, hàng chục id từ models.dev | Không UI; catalogue lấy từ cache của Vibe CLI + `/v1/models` |
| Mỗi alias một dòng, lẫn Voxtral/3B/embedding; context và max token dễ sai | Mỗi model thật một dòng; context và thinking level lấy đúng nguồn |
| Auth OIDC dễ hết hạn, lỗi 401/402 khó hiểu | Thử lần lượt mọi credential đang có; chỉ báo lỗi khi tất cả thất bại |
| Ảnh đi qua offload/rewrite phức tạp, ảnh từ tool dễ lỗi | Ảnh đọc qua attachment service; ảnh từ tool được gửi thành một user message |
| Meter hạn mức nằm trong page Settings phức tạp | Pill gọn dưới composer: Vibe/API còn bao nhiêu %, rê chuột xem tiền và ngày reset |
| Bundle nặng, nhiều route HTTP, dễ vỡ sau khi DSH cập nhật | Một file Host + hai module thuần, không dependency, không route HTTP |

## Model hiện ra (mặc định)

`mistral-large-4`, `mistral-5-flash`, `mistral-5-nano`, `mistral-medium-latest`, `mistral-small-2603`, `zai-glm-5-3`, `zai-glm-5-3-flash`, `deepseek-v4-1-flash-1017`, `codestral-2508`.

Danh sách này lấy từ cache `~/.vibe/model_catalog_cache.json` (bản mới nhất) và đối chiếu `/v1/models`; model mới trong cache sẽ tự xuất hiện. Các id cũ như `mistral-large-4-0`, `mistral-small-latest`, `mistral-5-0-flash`, `glm-5-3` vẫn resolve qua alias nên Session cũ không gãy.

## Cài đặt

Repo: <https://github.com/LongND1506/dsh-vibe-lite>.

```sh
# cách 1: cài trực tiếp từ GitHub
dsh plugin --profile desktop add github:LongND1506/dsh-vibe-lite
dsh --profile desktop

# cách 2: từ thư mục chứa dsh-vibe-lite
dsh plugin --profile desktop add ./dsh-vibe-lite
dsh --profile desktop
```

Hoặc **Plugins → Add plugin** và chọn thư mục này. Sau khi cài:

1. `llm-mistral-vibe` (bản cũ) bị tắt bởi patch của bundle này.
2. Row `llm-vibe-lite` bật route `mistral-vibe`.
3. Model mặc định và Session hiện tại không phải đổi gì.

Muốn gỡ hẳn bản cũ: **Plugins** → `dsh-mistral-vibe` → Remove. (Chỉ tắt cũng đủ; patch này đã tắt row của nó.)

## Credential

Không cần nhập key. Plugin thử theo thứ tự, dừng ở credential đầu tiên được API chấp nhận:

1. `apiKey` trong row config (nếu bạn đặt).
2. `credentialCommand` (nếu đặt) — dòng đầu của stdout là bearer.
3. `MISTRAL_API_KEY` trong credential store của Harness (hoặc biến môi trường).
4. Phiên **Vibe CLI OIDC** (`ai.mistral.vibe.oidc` / `cli-oidc:v1:tokens` trong Keychain macOS, hoặc `$VIBE_HOME/oidc_tokens.json` / `oidc_tokens.sealed.json`) — tự ưu tiên trước key cũ khi `$VIBE_HOME/auth_mechanism.json` là `oidc`, hết hạn thì tự refresh và ghi lại theo đúng schema của Vibe CLI.
5. `MISTRAL_API_KEY` trong `$VIBE_HOME/.env`.
6. Keychain macOS `ai.mistral.vibe` / `MISTRAL_API_KEY` — API key do Vibe CLI bản cũ lưu.
7. Phiên tài khoản Mistral mà plugin cũ để lại (`MISTRAL_VIBE_OIDC_SESSION`); hết hạn thì tự refresh và ghi lại.

`authMode: account` chỉ dùng các phiên OIDC (mục 4 & 7); `authMode: api-key` bỏ các phiên OIDC; mặc định `auto` thử tất cả. Nếu một credential bị 401/402/403/429, plugin thử credential kế tiếp trước khi báo lỗi, và ghi nhớ credential vừa chạy được cho các lượt sau.

## Cấu hình

Sửa `config` của row `llm-vibe-lite` trong `cordis.patch.yml` (hoặc để trống dùng mặc định):

| Khóa | Mặc định | Ý nghĩa |
|---|---|---|
| `displayName` | `Mistral Vibe` | Tên nhóm trong model picker |
| `baseURL` | `https://api.mistral.ai/v1` | Endpoint chat/models |
| `apiKeyEnv` | `MISTRAL_API_KEY` | Ref credential Harness |
| `accountSessionRef` | `MISTRAL_VIBE_OIDC_SESSION` | Ref phiên tài khoản Mistral |
| `authMode` | `auto` | `auto` \| `api-key` \| `account` |
| `credentialCommand` | — | Lệnh shell in bearer (tuỳ chọn) |
| `cataloguePath` | `$VIBE_HOME/model_catalog_cache.json` | Cache model của Vibe CLI |
| `includeModels` | `[]` | Thêm id ngoài danh sách mặc định |
| `excludeModels` | `[]` | Ẩn id khỏi picker (vẫn resolve được nếu là alias) |
| `maxOutputTokens` | `32768` | Trần `max_tokens` mỗi lượt; không phải giới hạn cứng của model |
| `imageMaxEdge` | `1568` | Cạnh dài tối đa của ảnh gửi đi (px) |
| `imageMaxBytesKb` | `2048` | Trần byte ảnh đã mã hoá mỗi ảnh |
| `callSource` | `vibe_code` | `metadata.call_source` gửi tới host Mistral; `false` để tắt |
| `showQuota` | `true` | Đăng ký pill hạn mức và route `/vibe-lite/quota`; `false` để ẩn hoàn toàn |
| `userAgent` | `vibe` | `vibe` \| `vibe-plain` \| `vibe-cli` \| `default` \| chuỗi tự do |
| `timeoutMs` | `600000` | Timeout một lượt stream |

Ví dụ:

```yaml
- id: llm-vibe-lite
  name: dsh-vibe-lite
  config:
    maxOutputTokens: 16384
    excludeModels: [zai-glm-5-3-flash]
```

## Thinking level

Level lấy từ `parameters.reasoning` của cache Vibe (hoặc bảng gia đình model khi cache thiếu), đổi `none` → `off`:

| Model | Level | Wire |
|---|---|---|
| `mistral-large-4` | low, medium, high | gửi nguyên |
| `mistral-5-flash`, `mistral-5-nano`, `zai-glm-5-3*` | low, high, max | gửi nguyên |
| `mistral-medium-latest`, `mistral-small-2603` | off, high | `off` → `none` |
| `deepseek-v4-1-flash-1017` | off, low, high, max | `off` → `none` |
| `codestral-2508` | — | không gửi `reasoning_effort` |

## Ảnh

- Ảnh trong tin nhắn người dùng được đọc qua `ctx.attachments.readImageRequest`, thu về cạnh dài `imageMaxEdge` rồi gửi dạng `image_url` data URL.
- Ảnh trong **kết quả tool** (ví dụ tool đọc ảnh) không thể nằm trong message `tool` của Mistral, nên plugin gom lại và gửi thành một message `user` ngay sau loạt tool — đây là chỗ bản cũ hay lỗi.
- Model không có vision: ảnh được thay bằng ghi chú text thay vì làm hỏng lượt.
- Không offload/rewrite lịch sử ảnh; transcript giữ nguyên.

## Hạn mức (pill dưới composer)

Plugin đăng ký route Host `GET /vibe-lite/quota` (có auth như mọi route của Web GUI) và một occupant `vibe-quota` trong slot `conversation.composer.dock`. Pill hiện:

- **bucket mà route này tiêu** trước (`Vibe` khi `callSource: vibe_code`, `API` khi tắt attribution), kèm % còn lại;
- bucket còn lại ngay cạnh, ví dụ `Vibe 56% · API 0%`;
- rê chuột: % đã dùng, số tiền đã dùng / hạn mức, ngày reset của cả hai;
- bấm: đọc lại ngay (`?refresh=1`), nếu không thì tự cập nhật mỗi 60 giây.

Host đọc `GET https://api.mistral.ai/v1/billing/budget` bằng credential tự tìm được, cache **5 phút** khi thành công và **1 phút** khi lỗi, nên không gọi Mistral mỗi lần poll. Không có credential hoặc route bị tắt (`showQuota: false`) thì pill ẩn, không hiện lỗi rác.

## Cache hit và usage

Mistral trả `prompt_tokens` **đã gồm** phần cache, còn DSH định nghĩa `inputTokens` là phần **chưa cache** và tự tính hit = `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)`.

Bản đầu của plugin map thẳng `prompt_tokens` vào `inputTokens`, nên DSH cộng cache hai lần và hiện hit thấp giả tạo (khoảng 50–66%) dù Mistral cache gần như toàn bộ prompt. Đã sửa: `inputTokens = prompt_tokens - cached_tokens`, `cacheReadTokens = cached_tokens`, `totalTokens` giữ nguyên tổng của Mistral.

Đo thật sau khi sửa: một prompt 4.330 token gửi hai lần cho kết quả lần hai `input 116 + cached 4.224`, hit **97,3%**; các bước hiện tại của Session dài báo `input ~300 + cached ~387.000`, hit **~99,9%**. Số liệu cũ đã ghi trong log không sửa hồi tố được; mở Session mới để thấy hit sạch từ đầu.

## Giới hạn

- Chỉ chat text + ảnh; không PDF/audio (Voxtral bị loại khỏi catalogue).
- Không hỗ trợ tool deferred/dynamic: tool có `deferLoading` bị bỏ khỏi request.
- `maxOutputTokens` mặc định 32768 là trần an toàn, không phải max thật của từng model.
- Catalogue cần `/v1/models` hoặc cache Vibe; nếu cả hai không có, plugin dùng danh sách offline 9 model ở trên.
- Một request = một lượt model; không giữ session Mistral riêng.

## Đã kiểm chứng

Ngày 2026-12-25, trên DSH 0.3.0-rc.4 → tự cập nhật 0.3.0-rc.5:

- Catalogue trả đúng 9 model, không còn Ministral 3B/Voxtral/embedding; alias cũ resolve đúng.
- Stream text, stream thinking, tool call (`get_time`), tool round-trip, ảnh người dùng và **ảnh từ tool** đều chạy qua adapter thật tới `api.mistral.ai`, và chunks được `BlockAssembler` của DSH lắp thành message hợp lệ.
- Auth bằng Keychain Vibe CLI và bằng phiên tài khoản Mistral (ID token + tenant headers) đều chạy.
- Refresh token có unit test với endpoint giả; chưa thử refresh thật để không xoay refresh token của tài khoản.
- `GET /v1/billing/budget` thật trả đủ hai bucket `vibe`/`api`; route `/vibe-lite/quota` trả cùng dữ liệu, có auth (401 nếu không có phiên trình duyệt).
- Slot `conversation.composer.dock` có occupant `vibe-quota` order 2, active, ngay sau `activity`/`usage` của DSH.

### Ghi chú kiểm chứng

- Plugin đã chạy trên DSH 0.3.0-rc.5 với route `mistral-vibe`, kể cả tool `read_image` (ảnh tool-result về model đúng).
- Route quota và slot `vibe-quota` đã được kiểm bằng service inspection/test; phần render pill trên composer nên được xác nhận trực tiếp trong Web GUI.

## English

A lean replacement for `dsh-mistral-vibe`: one Host route plus a small composer allowance pill, no settings page. It registers the same `mistral-vibe` route, disables the old row, and keeps the default model and existing Sessions working. The catalogue is built from the Vibe CLI cache plus `/v1/models` — one entry per real model with correct context and thinking levels — instead of a stored `modelsJson`. Credentials are discovered like the Vibe CLI does (Harness `MISTRAL_API_KEY`, Vibe CLI OIDC session in `ai.mistral.vibe.oidc` / `$VIBE_HOME/oidc_tokens*.json`, `$VIBE_HOME/.env`, legacy `ai.mistral.vibe` Keychain item, then the old plugin's Mistral account session) and every candidate is tried before a turn fails. Images, including images returned by tools, are supported. The pill reads `/v1/billing/budget` through the Host and shows both monthly buckets; hover for amounts and reset dates, click to refresh. Default output cap is 32768 tokens; images are scaled to a 1568 px long edge and 2 MiB. Tests: `npm test` is offline; `npm run test:live` needs a Mistral credential.
