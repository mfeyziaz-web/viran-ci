# قرارداد احراز هویت درخواست Provisioner در Data Plane

**وضعیت:** primitive رمزنگاری و قرارداد replay protection؛ هنوز هیچ HTTP endpoint یا binding واقعی به آن متصل نیست.

## هدف اعتماد

Worker مقصد باید ثابت کند درخواست امضاشده از Provisioner مورداعتماد VIRAN آمده، دقیقاً برای همین Worker مقصد صادر شده و در بازه زمانی معتبر است. کلید عمومی مورداعتماد باید از پیکربندی تحت کنترل خود Worker خوانده شود؛ دریافت کلید عمومی از Header، بدنه یا هر ورودی درخواست ممنوع است.

## امضای درخواست

ماژول `src/services/data-plane-provisioner-request-auth.ts` از Ed25519 استفاده می‌کند. بایت‌های امضاشده به‌صورت domain-separated و با tuple ثابت قرارداد نسخه ۱ ساخته می‌شوند:

```text
UTF8("VIRAN-DP-PROVISIONER-REQUEST-V1\0")
||
UTF8(JSON.stringify([
  1,
  provisionerId,
  audienceWorkerId,
  keyId,
  method,
  pathAndQuery,
  timestampMs,
  nonce,
  bodySha256
]))
```

بنابراین امضا به تمام موارد زیر متصل است:
- شناسه ثابت Provisioner؛
- شناسه immutable همان Worker مقصد؛
- شناسه کلید امضای Provisioner؛
- HTTP method و path به‌همراه query؛
- timestamp بر حسب Unix milliseconds؛
- nonce تصادفی ۳۲ بایتی Base64URL canonical؛
- SHA-256 بایت‌های خام body، پیش از parse یا normalize کردن JSON.

هر تغییر در method، path، query، body، Worker مقصد، شناسه‌ها، زمان یا nonce امضا را نامعتبر می‌کند.

## قواعد کلید

- Provisioner فقط با Private CryptoKey غیرقابل‌استخراج و دارای usage دقیقاً `sign` امضا می‌کند.
- Worker مقصد فقط Public CryptoKey غیرقابل‌استخراج و دارای usage دقیقاً `verify` را می‌پذیرد.
- کلید خصوصی Provisioner نباید به Worker مقصد ارسال شود.
- کلید عمومی مورداعتماد و `keyId` متناظر باید از تنظیمات/Secret تحت کنترل Worker مقصد بارگذاری شوند؛ `keyId` درخواست باید دقیقاً با شناسهٔ کلید pin‌شده برابر باشد و درخواست نمی‌تواند کلید یا شناسهٔ مورداعتماد را جایگزین کند.
- این PR محل نگهداری، تولید، rotation یا توزیع واقعی کلید Provisioner را ایجاد نمی‌کند. این‌ها به مرحله Provisioning امن جداگانه نیاز دارند.

## اعتبار زمانی و replay

- پیش‌فرض حداکثر اختلاف ساعت ۳۰ ثانیه است؛ مقدار قابل تنظیم فقط بین ۱ تا ۱۲۰ ثانیه پذیرفته می‌شود.
- timestamp خارج از بازه مجاز قبل از بررسی replay رد می‌شود.
- پس از اعتبارسنجی امضا، Worker باید nonce را با scope شامل `provisionerId + audienceWorkerId + keyId + nonce` در یک replay store پایدار و اتمیک claim کند.
- اگر nonce قبلاً مصرف شده باشد، درخواست با `replay_detected` رد می‌شود.
- اگر replay store در دسترس نباشد یا عملیات اتمیک آن شکست بخورد، درخواست fail-closed رد می‌شود.
- پیاده‌سازی replay store باید بین isolateها و درخواست‌های هم‌زمان مشترک و durable باشد؛ Map حافظه‌ای یا cache محلی برای Production کافی نیست.
- nonce باید تا پایان بازه‌ای که همان timestamp می‌تواند پذیرفته شود نگهداری شود؛ قرارداد به store مقدار `expiresAtMs = timestampMs + maxClockSkewMs` را می‌دهد.

## مرز فعلی پیاده‌سازی

این PR:
- ساخت پیام canonical و امضای Ed25519 را پیاده می‌کند؛
- اعتبارسنجی امضا، audience، شناسه Provisioner، زمان و nonce را پیاده می‌کند؛
- replay store را به‌صورت dependency اجباری تعریف می‌کند؛
- در تست‌ها duplicate، تغییر body/path/method/Worker، انقضا و خرابی replay store را پوشش می‌دهد.

این PR هنوز:
- endpoint یا route HTTP اضافه نمی‌کند؛
- replay store Durable Object یا D1 نمی‌سازد؛
- کلید Provisioner را ایجاد یا به Cloudflare Secret تبدیل نمی‌کند؛
- کلید عمومی را به Workerهای واقعی توزیع نمی‌کند؛
- عملیات واقعی Cloudflare یا Production را اجرا نمی‌کند.

تا زمانی که کلید عمومی مورداعتماد، کلید خصوصی Provisioner و replay store durable به‌صورت امن Provision و integration-test نشده‌اند، این primitive به‌تنهایی مرز احراز هویت عملیاتی محسوب نمی‌شود و نباید endpoint عمومی را فعال کرد.
