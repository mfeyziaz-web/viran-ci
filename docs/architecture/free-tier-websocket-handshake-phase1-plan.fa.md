# طرح اجرایی مرحله اول Prototype رایگان Data Plane: WebSocket Handshake

**وضعیت:** پیاده‌سازی محدود Handshake در ماژول مستقل انجام شده و CI برای آن موفق است؛ اما مرحله پذیرش WS-01 تا WS-12 هنوز کامل نیست. این سند مجوز Deploy یا تغییر منابع Cloudflare نیست.

## ۱. هدف و مرز مرحله

هدف این مرحله فقط اعتبارسنجی اولیه درخواست WebSocket و ایجاد یک Handshake آزمایشی در محیط تست محلی است؛ نه ساخت سرویس VPN قابل فروش.

Handler در فایل `src/providers/worker-native/websocket-handshake.ts` قرار دارد و عمداً از Worker entry جدا نگه داشته شده است. این تصمیم امنیتی است: تا وقتی سازوکار فعال‌سازی صرفاً آزمایشی و غیرقابل‌دسترسی در production وجود ندارد، route عمومی حتی با پیشوند prototype اضافه نمی‌شود.

در نتیجه:
- فراخوانی مستقیم handler در تست، مسیر معتبر Handshake را می‌آزماید.
- مسیر `/__prototype__/websocket` در Worker entry ثبت نشده و باید 404 بماند.
- این پیاده‌سازی هیچ VLESS authentication، TCP/DNS، relay، Usage producer یا Final Watermark ندارد.

## ۲. محدودیت صفرهزینه و عدم تغییر زیرساخت

مجاز:
- TypeScript و APIهای Worker موجود در Runtime؛
- Vitest و Cloudflare Vitest Plugin در حالت local؛
- تست‌های محلی با `remoteBindings: false`.

ممنوع:
- Workers Paid، Spectrum، Containers، VPS، Gateway خارجی یا هر dependency/سرویس پولی؛
- هرگونه Cloudflare resource، secret، binding، route، domain یا account mutation؛
- `wrangler deploy`، `wrangler dev --remote` یا هر remote operation؛
- outbound TCP، DNS lookup و relay؛
- صدور credential مشتری یا فعال‌سازی مسیر در Telegram/پنل؛
- Usage producer، Final Watermark یا آزادسازی رزرو؛
- WireGuard و UDP.

## ۳. رفتار پیاده‌سازی‌شده

Handler فعلی:
1. فقط `GET` را می‌پذیرد.
2. مقدار `Upgrade: websocket` را بدون حساسیت به بزرگی حروف بررسی می‌کند.
3. وجود token مستقل `upgrade` در `Connection` را بررسی می‌کند.
4. نسخه WebSocket برابر 13 و وجود کلید غیرخالی را بررسی می‌کند.
5. با `WebSocketPair` پاسخ 101 ایجاد می‌کند.
6. پس از دریافت هر پیام، اتصال را با کد 1008 و دلیل `relay_not_implemented` می‌بندد.
7. برای close/error پاک‌سازی listenerها را انجام می‌دهد.
8. هیچ socket مقصد، DNS، احراز هویت، VLESS parsing، relay یا usage report اجرا نمی‌کند.

این handler از Worker entry فراخوانی نمی‌شود. تست مسیر 404 را عمداً تثبیت می‌کند.

## ۴. معیارهای پذیرش

| شناسه | سناریو | وضعیت فعلی |
|---|---|---|
| WS-01 | GET بدون Upgrade | تست شده؛ رد می‌شود |
| WS-02 | روش غیر GET | تست شده؛ رد می‌شود |
| WS-03 | Upgrade نامعتبر | تست شده؛ رد می‌شود |
| WS-04 | Handshake معتبر در runtime محلی | تست شده؛ پاسخ 101 |
| WS-05 | مقدارهای تکراری/مبهم Upgrade | تست شده؛ رد می‌شود |
| WS-06 | پیام متنی client | تست شده؛ اتصال با کد 1008 بسته و listenerها پاک می‌شوند |
| WS-07 | payload باینری | تست شده؛ payload تفسیر نمی‌شود و اتصال با کد 1008 بسته می‌شود |
| WS-08 | قطع اتصال از سوی client | تست شده؛ listenerها پاک می‌شوند و close دوم انجام نمی‌شود |
| WS-09 | close/error از سوی server | تست شده؛ cleanup انجام می‌شود و close اضافی رخ نمی‌دهد |
| WS-10 | عدم اختلال در routeهای قبلی | health حفظ شده؛ dispatch مسیرهای webhook و usage از Worker entry نیز با نبود binding به‌صورت regression تست شده است |
| WS-11 | مسیر prototype ثبت‌نشده | تست شده؛ 404 |
| WS-12 | Deploy Guard | در CI موفق |

**اعتبارسنجی ورودی:** قالب Base64 کلید با الگوی دقیق 16 بایت و decode واقعی بررسی می‌شود؛ کلید با padding نامعتبر رد می‌شود. تست duplicate header در حد رفتار Headers/Request در runtime فعلی است و نباید معادل پوشش تمام حالت‌های parser پروتکل تلقی شود.

## ۵. شواهد تست و CI

تست اختصاصی در `test/worker-native-websocket-handshake.test.ts` سناریوهای ورودی، header، lifecycle، پاک‌سازی listenerها، عدم ثبت route prototype و حفظ health را پوشش می‌دهد. دو regression test در `test/worker.test.ts` نیز dispatch مسیرهای Telegram webhook و Data Plane usage را از Worker entry بررسی می‌کنند. این تست‌ها با bindingهای غایب پاسخ 503 مورد انتظار را بررسی می‌کنند و جایگزین تست end-to-end با credential واقعی نیستند.

GitHub Actions برای Commit زیر با وضعیت نهایی success تمام شد:
- Commit نهایی: `60d8358a6d2ee3908e50673c98afdfb38645e2d7`
- Run نهایی: https://github.com/mfeyziaz-web/viran/actions/runs/48191478855
- نتیجه Run: `success`
- Job: `Typecheck and runtime tests`

مراحل همگی موفق بودند:
- Install dependencies
- Generate Cloudflare binding types
- Typecheck
- Run Worker runtime tests
- Verify production deployment remains blocked

این CI همه مراحل Install dependencies، Generate Cloudflare binding types، Typecheck، کل Worker runtime tests و Verify production deployment remains blocked را با موفقیت گذراند. اجرای موفق، فقط تست‌های نوشته‌شده و رفتار prototype محدود را تأیید می‌کند؛ نه عملکرد VPN، relay یا کیفیت سرویس.

## ۶. ترتیب ادامه کار

1. تست‌های lifecycle برای پیام متنی و باینری، قطع اتصال client و close/error server اضافه و در CI موفق شدند.
2. اعتبارسنجی قالب و طول کلید WebSocket سخت‌گیرانه شد و تست‌های ورودی موفق شدند.
3. regression dispatch مسیرهای health، Telegram webhook و Data Plane usage در Worker entry پوشش داده شد؛ مسیرهای webhook و usage در تست نبود binding با پاسخ 503 بررسی می‌شوند.
4. Typecheck و کل test suite موفق شدند.
5. CI و Deploy Guard برای Commit نهایی موفق شدند.
6. Diff مربوط به Commit `60d8358` فقط فایل `test/worker.test.ts` را تغییر داده است؛ هیچ Wrangler config، binding، secret یا منبع Cloudflare تغییر نکرده است.

موارد بالا برای prototype handshake محدود انجام شده‌اند. این موفقیت به‌تنهایی مجوز آغاز TCP یا فعال‌سازی route عمومی نیست؛ پیش از هر مرحله بعدی، بازبینی امنیتی و تکمیل قراردادهای مقصد/SSRF، اتصال و relay لازم است.

## ۷. گیت پایان مرحله

معیارهای تستی WS-01 تا WS-09 و WS-11 تا WS-12 در prototype فعلی پوشش داده شده‌اند. WS-10 در سطح health و dispatch مسیرهای موجود با bindingهای غایب تست شده است؛ این تست‌ها صحت end-to-end webhook و ingestion با credential/DB واقعی را اثبات نمی‌کنند. بنابراین پذیرش این مرحله فقط به معنی موفقیت prototype محلی handshake است، نه آمادگی Data Plane یا VPN عملیاتی.

حتی پس از موفقیت این مرحله، فقط Handshake محدود اثبات می‌شود؛ نه VLESS relay، پینگ، سرعت، کیفیت، quota enforcement، مصرف Upload/Download، دوام اتصال یا امکان فروش.

## ۸. مراحل بعدی خارج از این تغییر

پس از پذیرش این مرحله، طراحی جداگانه لازم است برای:
- VLESS authentication و اشتراک/Lease واقعی؛
- policy مقصد و جلوگیری از SSRF/private-network access؛
- TCP connect و relay دوطرفه؛
- backpressure، timeout و قطع/بازیابی اتصال؛
- اندازه‌گیری دقیق Upload/Download و durability.

UDP و WireGuard خارج از این Prototype هستند.
