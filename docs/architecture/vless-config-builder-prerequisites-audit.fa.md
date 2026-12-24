# ممیزی پیش‌نیازهای VLESS Config Builder

تاریخ: 2026-12-09  
شاخه: `develop`  
HEAD مبنا: `3669eaebf73d21d1ebdc4fedb5713aeb68f53a82`

## نتیجه

**ساخت Builder نهایی هنوز ایمن نیست.** مخزن فقط `workers.service_url` و `workers.protocol_capabilities_json` را به‌عنوان اطلاعات endpoint/قابلیت Worker دارد. در کد فعلی نه مسیر WebSocket واقعی ثبت شده، نه پیاده‌سازی Data Plane وجود دارد که مسیر و تنظیمات TLS را تعیین کند، و نه route عمومی WebSocket فعال است.

تولید URI با فرض مسیرهایی مانند `/ws` یا `/`، یا افزودن پارامترهای Host/SNI بدون قرارداد اجرایی، جعل پیکربندی سرویس خواهد بود.

## شواهد مخزن

1. Migration 0001 در جدول `workers` این موارد را دارد:
   - `service_url TEXT`
   - `protocol_capabilities_json TEXT`
   - وضعیت Worker و زمان‌های health check
   - هیچ ستون صریحی برای WebSocket path، Host header یا TLS server name ندارد.
2. Migration 0011، Credential را به Assignment و Worker متصل می‌کند؛ اما تنظیمات Transport را ثبت نمی‌کند.
3. `DataPlaneProvider` قرارداد عمومی `provision/suspend/resume/revoke` را تعریف می‌کند، ولی Provider اجرایی Worker در این مسیر وجود ندارد.
4. `websocket-upgrade.ts` فقط primitive ایزوله Upgrade است و مسیر URL را اعتبارسنجی نمی‌کند؛ به `src/index.ts` نیز متصل نیست.
5. `src/index.ts` هیچ route برای WebSocket/VLESS ندارد.
6. `vless-config-validation.ts` فعلی فقط protocol، UUID، hostname، port، `security=tls` و `type=ws` را کنترل می‌کند. مسیر URI، queryهای اضافه، fragment و تطبیق دقیق endpoint را کنترل نمی‌کند؛ بنابراین برای اثبات اتصال کانفیگ به endpoint واقعی کافی نیست.

## شکاف مهم در Resolver موجود

Resolver هنگام بازیابی، کانفیگ را با `workers.service_url` دوباره تطبیق می‌دهد؛ اما اعتبارسنج فعلی فقط hostname را مقایسه می‌کند. در نتیجه اگر مسیر WebSocket یا تنظیمات endpoint تغییر کند، تغییر مسیر لزوماً تشخیص داده نمی‌شود.

قبل از استفاده از Builder باید قرارداد اعتبارسنجی ارتقا یابد تا حداقل این موارد را دقیقاً تطبیق دهد:
- scheme عمومی endpoint باید HTTPS باشد؛
- hostname و port نهایی دقیقاً مشخص باشند؛
- مسیر WebSocket از metadata معتبر استخراج و با URI برابر باشد؛
- queryهای مجاز محدود و صریح باشند؛
- SNI/Host فقط وقتی مقدار مستقل و مستند دارند ثبت شوند؛ در حالت معمول نباید بی‌دلیل تکرار شوند؛
- fragment، userinfo، پارامترهای تکراری یا ناشناخته رد شوند.

## قرارداد پیشنهادی برای Endpoint Metadata

به‌جای حدس یا استفاده از `protocol_capabilities_json` به‌عنوان منبع تنظیمات اتصال، یک قرارداد versioned و قابل اعتبارسنجی برای endpoint هر Worker لازم است. حداقل داده پیشنهادی:

- `schemaVersion`
- `protocol: "vless"`
- `transport: "ws"`
- `publicBaseUrl`: HTTPS origin یا URL پایه‌ای که معنا و نرمال‌سازی آن دقیقاً تعریف شده باشد
- `webSocketPath`: مسیر صریحی که واقعاً در Data Plane نصب شده است
- `tlsServerName`: فقط در صورت تفاوت واقعی با hostname عمومی
- `webSocketHost`: فقط در صورت نیاز واقعی به Host مستقل
- `endpointRevision`: نسخه/شناسه تغییرناپذیر تنظیمات endpoint

این metadata باید از منبع Provisioning مورداعتماد بیاید، نه از ورودی مشتری یا درخواست صدور Credential. اگر Data Plane هنوز مسیر را نصب یا تأیید نکرده باشد، Builder باید با خطای مشخص fail-closed متوقف شود.

## قرارداد Builder پس از رفع پیش‌نیاز

Builder باید یک تابع خالص و deterministic باشد که ورودی آن فقط شامل:
- UUID معتبر Credential؛
- Assignment فعال و شناسه Worker؛
- Endpoint Metadata معتبر و نسخه‌دار؛
- label نمایشی اختیاری و محدودشده؛

باشد و خروجی آن URI استاندارد VLESS/TLS/WebSocket را تولید کند.

قواعد:
- هیچ مسیر پیش‌فرضی حدس زده نشود.
- هیچ hostname یا path از کاربر دریافت نشود.
- هیچ email، Cloudflare account ID، secret یا اطلاعات داخلی وارد URI نشود.
- مقدار UUID با URL encoding استاندارد درج شود.
- queryها با URLSearchParams و allowlist ثابت ساخته شوند.
- خروجی بلافاصله با parser و validator مستقل بررسی شود.
- Builder نباید D1 را بخواند، Credential صادر کند، route را فعال کند یا شبکه را باز کند.
- تغییر endpoint revision باید بازیابی کانفیگ قدیمی را متوقف کند؛ چرخش Credential فقط طبق سیاست Assignment/Failover انجام شود، نه صرفاً به‌دلیل تغییر تصادفی metadata.

## ترتیب اجرایی پیشنهادی

1. تعیین و پیاده‌سازی Worker Data Plane endpoint واقعی و مسیر WebSocket آن، ابتدا در حالت آزمایشی ایزوله.
2. تعریف schema نسخه‌دار برای endpoint metadata و قرارداد Provisioning/ثبت آن.
3. اصلاح Resolver validator برای تطبیق دقیق path و پارامترها.
4. ساخت pure VLESS Config Builder و تست‌های deterministic.
5. اتصال خروجی Builder به سرویس صدور Credential؛ حذف امکان پذیرش `configText` دلخواه از مرزهای بالاتر.
6. پس از تست کامل، بررسی جداگانه اتصال به Order/Failover/Telegram. این سند هیچ مجوزی برای فعال‌کردن route یا Deploy صادر نمی‌کند.

## تست‌های الزامی Builder

- UUID canonical و compact؛ UUID نامعتبر و حروف/کاراکترهای URL encoded؛
- HTTPS origin معتبر و رد HTTP، userinfo، fragment و URLهای مبهم؛
- path دقیق شامل percent-encoding و slashهای تکراری؛
- رد endpoint فاقد WebSocket path؛
- رد queryهای ناشناخته/تکراری؛
- Host/SNI فقط در صورت وجود مقادیر معتبر و صریح؛
- تطبیق URI تولیدی با endpoint metadata؛
- تغییر endpoint revision/path و رد کانفیگ ذخیره‌شده قدیمی؛
- عدم نشت شناسه حساب، Secret یا متن داخلی؛
- خروجی deterministic برای ورودی یکسان.

## وضعیت تغییرات

این ممیزی فقط مستندات است. هیچ کد اجرایی، Migration، Secret، Binding، Worker، D1 یا منبع Cloudflare تغییر نکرده و هیچ Deploy انجام نشده است.


## اجرای مرحله قرارداد Metadata و Resolver — 2026-12-09

### تغییرات ثبت‌شده

- `src/services/vless-endpoint-metadata.ts`: parser/validator خالص برای قرارداد VLESS/WS نسخه ۱؛ path باید صریح، absolute، بدون query/fragment، backslash، control character، dot-segment یا encoded separator باشد.
- `migrations/0013_worker_vless_endpoint_metadata.sql`: افزودن ستون nullable `workers.vless_endpoint_metadata_json` با کنترل JSON و index.
- `src/services/vless-config-validation.ts`: تطبیق دقیق URI با origin، path، allowlist پارامترها، UUID، SNI و Host.
- Resolver و Issuance اکنون metadata را می‌خوانند و در صورت نبود یا ناسازگاری، fail-closed رد می‌کنند.
- تست‌های مستقیم Metadata و URI و تست Resolver برای تغییر path و نبود metadata اضافه شده‌اند.

### نتیجه تست

- Worker Runtime CI: `48339158362` — موفق، 30 فایل و 510 تست، Typecheck موفق، Deploy Guard فعال.
- SQLite Migration CI: `48339158281` — موفق، زنجیره Migration از 0001 تا 0013.
- یک شکست قبلی در تست URI به‌علت escape نادرست regex کنترل‌کاراکتر رخ داد؛ regex اصلاح شد و اجرای بعدی کامل موفق بود.

### محدودیت باقی‌مانده

این مرحله فقط قرارداد داده و fail-closed validation را ایجاد کرده است. هنوز هیچ Provider/Provisioner واقعی وجود ندارد که metadata را از Worker مستقرشده تولید کند؛ هیچ Route واقعی به این metadata متصل نیست. D1 JSON به‌تنهایی مرز اعتماد نیست. هیچ Builder تولیدکننده URI، Telegram delivery، Route عمومی، Secret، Binding یا Deploy در این مرحله اضافه نشده است.

بنابراین Config Builder هنوز نباید به‌صورت عملیاتی ساخته یا فعال شود تا مسیر Provisioning معتبر و قرارداد ثبت metadata تکمیل شود. گام بعدی، طراحی Provider اجرایی Worker و تولید metadata از تنظیمات واقعی همان استقرار است؛ نه پرکردن دستی path یا فرض `/ws`.
