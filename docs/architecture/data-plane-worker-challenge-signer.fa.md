# قرارداد امضای Challenge در Worker مقصد

**وضعیت:** primitive محلی امضای Ed25519؛ هیچ route یا endpoint شبکه‌ای اضافه نشده است.

## رفتار

ماژول `src/services/data-plane-worker-challenge-signer.ts` یک `CryptoKey` از نوع Private، غیرقابل‌استخراج و با تنها مجوز `sign` می‌گیرد. سپس فقط tuple ثابت قرارداد Challenge نسخه ۱ را امضا می‌کند و امضای ۶۴ بایتی را به Base64URL بدون padding برمی‌گرداند.

ورودی‌های امضاشونده:
- purpose: فقط `enrollment` یا `rotation`
- sourceInstanceId و keyId: شناسه‌های معتبر و محدود به حروف/اعداد/`_`/`-`
- keyVersion: عدد صحیح مثبت
- expiresAt: timestamp صحیح مثبت بر حسب Unix milliseconds
- nonce: دقیقاً ۳۲ بایت Base64URL canonical

بایت‌های امضاشونده از همان تابع مشترک قرارداد lifecycle ساخته می‌شوند:
`UTF8("VIRAN-DP-KEY-CHALLENGE-V1\\0") || UTF8(JSON.stringify([1,purpose,sourceInstanceId,keyId,keyVersion,expiresAt,nonce]))`

## مرز امنیتی

- این ماژول endpoint نیست و خودش هیچ درخواست HTTP را نمی‌پذیرد.
- فراخواننده آینده باید قبل از دسترسی شبکه‌ای، احراز هویت Provisioner و محدودسازی نرخ/دامنه درخواست را پیاده کند.
- امضای موفق به‌تنهایی Source را فعال نمی‌کند؛ Control Plane باید امضا را با کلید عمومی ثبت‌شده در D1 و Challenge pending اعتبارسنجی کند.
- هیچ کلید خصوصی صادر، serialize، log یا ذخیره نمی‌شود.
- کلید runtime باید CryptoKey غیرقابل‌استخراج با algorithm برابر Ed25519 و usages دقیقاً برابر `["sign"]` باشد.
- این PR هیچ binding، Worker، Secret، Account، D1 یا deployment واقعی را ایجاد یا تغییر نمی‌دهد.

## تست

تست‌ها امضا را با کلید عمومی متناظر verify می‌کنند و ورودی malformed، nonce غیرcanonical، کلید عمومی، کلید قابل‌استخراج و سناریوی Rotation را پوشش می‌دهند. این تست‌ها رفتار Web Crypto در محیط تست Worker را بررسی می‌کنند؛ به‌تنهایی persistence واقعی Cloudflare Secret را اثبات نمی‌کنند.
