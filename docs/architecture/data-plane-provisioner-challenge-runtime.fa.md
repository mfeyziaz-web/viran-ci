# قرارداد پیکربندی Runtime برای Challenge امضاشده Data Plane

**وضعیت:** resolver و آزمون‌های Worker Runtime اضافه شده‌اند؛ هنوز route به Worker Router متصل نیست و هیچ binding عملیاتی Production تعریف نشده است.

## ورودی‌های موردنیاز

Worker مقصد برای آماده‌سازی handler باید مقادیر زیر را از پیکربندی تحت کنترل خودش دریافت کند:

| نام | محتوا |
|---|---|
| `VIRAN_DP_PROVISIONER_ID` | شناسه ثابت Provisioner مورداعتماد |
| `VIRAN_DP_PROVISIONER_KEY_ID` | شناسه کلید عمومی Provisioner |
| `VIRAN_DP_PROVISIONER_PUBLIC_KEY` | کلید عمومی خام Ed25519 با ۳۲ بایت، Base64URL canonical |
| `VIRAN_DP_AUDIENCE_WORKER_ID` | شناسه immutable همین Worker |
| `VIRAN_DP_SOURCE_INSTANCE_ID` | شناسه Source مورد انتظار |
| `VIRAN_DP_WORKER_SIGNING_KEY_ID` | شناسه immutable کلید امضای Worker |
| `VIRAN_DP_WORKER_SIGNING_KEY_VERSION` | نسخه مثبت و canonical کلید |
| `PROVISIONER_REPLAY` | Durable Object namespace برای replay protection |

کلید خصوصی Worker به‌صورت متغیر متنی یا مقدار D1/KV خوانده نمی‌شود. باید از binding نوع Cloudflare `secret_key` و الگوریتم Ed25519 با usage دقیقاً `sign` وارد Runtime شود.

## نام binding کلید خصوصی

نام binding با تابع مشترک `dataPlaneSigningKeyBindingName(keyId)` ساخته می‌شود:

`VIRAN_DP_SK_<32 HEX CHARACTERS>`

Resolver نام را از Key ID پیکربندی‌شده محاسبه می‌کند و مقدار متناظر را از Environment می‌خواند. مقدار باید CryptoKey خصوصی Ed25519، غیرقابل‌استخراج و دارای usage یگانه `sign` باشد. مقدار رشته‌ای، کلید عمومی، کلید قابل‌استخراج یا کلیدی با usage اضافی رد می‌شود.

## رفتار fail-closed

- نبودن یا نامعتبر بودن هر شناسه، نسخه یا کلید عمومی: `invalid_configuration`
- نبودن Durable Object replay namespace: `missing_replay_store`
- نبودن یا نامعتبر بودن Worker secret_key binding: `missing_signing_key`
- هیچ مقدار پیش‌فرضی برای هویت‌ها یا کلیدها ساخته نمی‌شود.
- Resolver فقط dependencyهای handler را آماده می‌کند؛ درخواست HTTP را نمی‌پذیرد و route را mount نمی‌کند.

## مرزهای این تغییر

- هیچ Production binding، migration یا Secret در `wrangler.jsonc` اضافه نشده است.
- binding مربوط به replay در حال حاضر فقط در محیط test تعریف شده است.
- هیچ Worker، Secret، D1، Account یا API token واقعی Cloudflare تغییر نکرده است.
- فعال‌سازی route نیازمند بازبینی مستقل پیکربندی Production، دسترسی Provisioner و lifecycle واقعی کلیدهاست.
- این مرحله به‌تنهایی enrollment یا Source را فعال نمی‌کند و اثبات runtime واقعی Cloudflare محسوب نمی‌شود.
