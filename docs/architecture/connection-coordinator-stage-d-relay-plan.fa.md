# برنامهٔ Stage D: اتصال امن Auth تا Relay

## وضعیت

این سند برنامهٔ اجرایی و ممیزی پیش از پیاده‌سازی Stage D است؛ کد اجرایی یا مسیر عمومی جدیدی در این PR اضافه نمی‌شود. هدف Stage D اتصال واقعی WebSocket/VLESS به احراز هویت، Admission Saga، سیاست مقصد، TCP و Relay است؛ به‌نحوی که هیچ payloadی پیش از تأیید کامل Admission عبور نکند.

PR25 فقط هماهنگی Coordinator و Quota Ledger را در لایهٔ trusted orchestration انجام می‌دهد. سبز شدن CI آن به‌معنای آماده بودن Data Plane برای ترافیک واقعی نیست.

## وضعیت فعلی کد

بررسی درخت منبع در Commit مبنای این برنامه نشان می‌دهد:

- `src/index.ts` فقط routeهای Telegram webhook، internal data-plane challenge و health را ثبت می‌کند؛ مسیر VLESS/WebSocket وجود ندارد.
- `vless.ts` یک parser برای اولین درخواست TCP در پیام باینری WebSocket دارد و UUID را استخراج می‌کند؛ خودش credential را به مشتری/اشتراک/Assignment متصل یا احراز هویت نمی‌کند.
- `websocket-upgrade.ts` و `websocket-handshake.ts` primitiveهای جدا و بدون مسیر کامل Auth/Relay هستند.
- `websocket-tcp-bridge.ts` دو جریان را با محدودیت صف و backpressure متصل می‌کند، اما احراز هویت، VLESS، مقصد، quota، Byte Grant و lifecycle Coordinator را مدیریت نمی‌کند.
- `tcp-socket-opener.ts` سیاست مقصد و اعتبارسنجی DNS/IP را پیش از اتصال اعمال می‌کند؛ به‌تنهایی مجوز کاربر یا quota را بررسی نمی‌کند.
- `ConnectionCoordinatorDO` و `QuotaLedgerDO` در محیط test binding دارند؛ در پیکربندی پیش‌فرض Worker هنوز binding تولیدی برای آن‌ها تعریف نشده است.
- مدل Quota Ledger، Session و Byte Grant و وضعیت‌های open/uncertain/settled را می‌شناسد؛ اما bridge فعلی شمارش و محدودسازی مجموع بایت‌های upload + download را انجام نمی‌دهد.
- `admitConnection` در PR25 پس از Coordinator activation نتیجهٔ admitted می‌دهد، ولی socket را باز یا Relay را آغاز نمی‌کند.

بنابراین وصل کردن مستقیم primitiveهای موجود به route عمومی کافی و امن نیست.

## هدف و ترتیب لازم برای مسیر نهایی

مسیر نهایی باید این مرزها را به‌ترتیب رعایت کند:

1. **WebSocket handshake محدود و امن:** فقط متد و Upgrade معتبر؛ محدودیت اندازهٔ پیام، تعداد پیام‌های اولیه و timeout برای تکمیل VLESS header.
2. **Parse بدون عبور داده:** فقط TCP command پشتیبانی شود. UDP، addon یا ورودی ناقص/نامعتبر رد شود. بایت‌های بعد از VLESS header تا پایان Admission فقط در حافظهٔ محدود نگهداری شوند.
3. **احراز هویت واقعی UUID:** UUID باید با credential فعال و معتبر در مخزن VIRAN تطبیق داده شود و به subscription، assignment و Worker مشخص برسد. UUID به‌تنهایی مجوز نیست. هیچ email یا Cloudflare account identifier در پاسخ یا config مشتری افشا نشود.
4. **اعتبارسنجی وضعیت تجاری:** subscription فعال، زمان انقضا، quota باقی‌مانده، assignment فعال و credential متناظر باید از منابع authoritative خوانده شوند. هر تعارض یا دادهٔ نامعلوم باید fail-closed شود.
5. **Admission Saga:** همان شناسه‌های پایدار و retry دقیق PR25 استفاده شوند. Coordinator ابتدا pending را ثبت کند؛ Quota Ledger اولین Byte Grant را ایجاد کند؛ سپس فقط پس از اثبات نتیجهٔ هر دو مرحله، Coordinator active شود.
6. **سیاست مقصد:** host/port با سیاست موجود بررسی شود؛ همهٔ DNS A/AAAA پاسخ‌ها اعتبارسنجی شوند و اتصال فقط به IP معتبر انجام شود تا DNS rebinding رخ ندهد.
7. **آماده‌سازی Relay بدون ارسال payload:** WebSocket و TCP handlerها باید پیش از handoff آماده باشند، اما هر دو جهت forwarding تا تأیید وضعیت active مسدود بمانند.
8. **شروع Relay:** فقط پس از مشاهدهٔ قطعی Coordinator active و Byte Grant منطبق، gate باز شود. payload اولیهٔ همراه VLESS header نیز دقیقاً مانند بایت‌های بعدی مشمول همان quota gate باشد.
9. **شمارش quota:** upload و download با هم از یک سقف Byte Grant کم شوند. هیچ بایتی بدون grant معتبر ارسال یا دریافت نشود؛ اندازه‌گیری باید قبل از عبور هر chunk انجام شود و مجموع بایت‌ها از سقف grant تجاوز نکند.
10. **پایان و خطا:** close، socket failure، WebSocket error، timeout و isolate interruption باید وضعیت اتصال و Byte Grant را بدون آزادسازی حدسی ثبت کنند. هر وضعیت نامعلوم باید slot و quota را محافظه‌کارانه نگه دارد تا reconciliation معتبر انجام شود.

## نکتهٔ طراحی حیاتی: مرز activation و socket

در وضعیت فعلی PR25، Coordinator پیش از بازگشت موفق Saga به active می‌رسد. اگر پس از آن TCP connect یا آماده‌سازی bridge شکست بخورد، pending-abort دیگر مجاز نیست؛ استفاده از Relay-close confirmation برای اتصالی که Relay آن شروع نشده نیز جعل معنای close است.

پس Stage D نباید صرفاً پس از `admitConnection()`، socket را باز کند و در خطا آن را با `confirm_close` آزاد کند.

پیش از پیاده‌سازی باید یک قرارداد «prepare then activate then start» طراحی و تست شود:

- پس از احراز هویت و ایجاد pending + Byte Grant، مقصد و TCP socket آماده شوند، اما هیچ payloadی نوشته نشود.
- bridge در حالت prepared، listenerها و کنترل backpressure را نصب کند، اما pumpها بسته بمانند.
- فقط پس از موفقیت قطعی activation، bridge با یک عملیات start کنترل‌شده forwarding را آغاز کند.
- شکست قطعی پیش از activation می‌تواند با close/uncertain کردن quota و abort امن pending جبران شود.
- پاسخ نامعلوم activation هرگز به abort یا شروع Relay منجر نشود؛ ابتدا وضعیت جاری Coordinator و Ledger با همان شناسه‌ها reconcile شود.
- خطای پس از activation که نتوان آن را با مدرک معتبر close کرد، اتصال را uncertain و slot را اشغال نگه دارد؛ آزادسازی حدسی ممنوع است.

این قرارداد احتمالاً به یک مرحلهٔ prepare در Saga و API دو مرحله‌ای برای bridge نیاز دارد. نام و جزئیات API تا زمان تست failure-injection قطعی نیست.

## دامنهٔ پیشنهادی PRهای Stage D

برای جلوگیری از یک تغییر بزرگ و غیرقابل‌بررسی، Stage D به PRهای مستقل تقسیم شود:

### D1 — قرارداد Auth و اتصال هویت‌ها

- تعریف منبع authoritative نگاشت VLESS UUID به credential، subscription، assignment و Worker.
- بررسی lifecycle credential و revocation؛ جلوگیری از استفادهٔ دوباره یا اتصال credential به assignment نامرتبط.
- تعریف قرارداد دریافت هویت از مخزن و مرزهای اعتماد؛ بدون route عمومی.
- تست‌های عدم تطابق، credential غیرفعال/منقضی/لغوشده، subscription و assignment نامعتبر و پاسخ‌های نامعلوم.

### D2 — Relay preparation و quota-gated bridge

- API آماده‌سازی و شروع جداگانهٔ bridge.
- gate برای هر دو جهت و شمارش مجموع upload + download.
- جلوگیری از عبور payload اولیه پیش از start و جلوگیری از عبور حتی یک بایت بیش از grant.
- backpressure، محدودیت حافظه، cancellation و cleanup idempotent.
- تست مرزی grant، chunkهای بزرگ، payload اولیه، قطع هم‌زمان دو سمت و خطای stream.

### D3 — اتصال end-to-end در مسیر داخلی

- ترکیب handshake، parse، Auth، Admission، destination policy، socket preparation و gated Relay.
- عدم ثبت route عمومی در این PR؛ ابتدا تست‌های Worker runtime و integration با Durable Objectهای ایزوله.
- اثبات ترتیب رخدادها با event trace: هیچ `relay.write` یا `websocket.send` پیش از admission فعال و grant معتبر رخ ندهد.
- failure injection در هر مرز await و پس از commit/قبل از دریافت پاسخ.
- تست concurrency و retry با شناسه‌های ثابت و عدم ایجاد Session/Grant/Connection تکراری.

### D4 — بازبینی امنیتی و آمادگی مسیر

- بازبینی مستقل احراز هویت، SSRF/DNS، replay، fencing، quota, memory/backpressure و logging.
- بررسی سیاست‌های close و reconciliation؛ هیچ اتصال uncertain نباید خودکار به closed تبدیل شود.
- route عمومی فقط پس از تأیید این PR و تصمیم صریح جداگانه دربارهٔ فعال‌سازی آن مطرح شود.

## تست‌های اجباری پیش از هر ادعای آمادگی

- VLESS header ناقص، چندتکه، بیش‌ازحد بزرگ و malformed.
- UUID ناشناس، credential revoked و تعارض subscription/assignment/Worker.
- retry یکسان و retry با همان ID ولی payload متفاوت.
- خطای قطعی/نامعلوم Coordinator reserve، Quota admission، activation و readback.
- DNS دارای IP خصوصی/رزروشده در یکی از پاسخ‌ها، DNS failure و تغییر پاسخ.
- socket open failure و timeout قبل از activation؛ هیچ payloadی ارسال نشود.
- activation commit با پاسخ گم‌شده؛ Relay تا readback قطعی شروع نشود.
- یک بایت قبل، دقیقاً روی مرز و یک بایت بعد از Byte Grant در هر جهت.
- upload و download هم‌زمان که مجموعشان از grant بیشتر می‌شود.
- close/error هم‌زمان، socket half-close، cancellation و restart.
- اثبات اینکه هر خطای مبهم slot یا quota را حدسی آزاد نمی‌کند.
- تست‌های load و concurrency با آخرین slot؛ هنوز هیچ ظرفیت واقعی از این تست‌ها به‌تنهایی برای Cloudflare استنتاج نشود.

## موارد خارج از دامنه و حفاظ‌ها

- هیچ migration، D1 schema، production binding، Durable Object namespace، secret، Worker route، webhook، cron یا deployment در PR برنامه ایجاد نمی‌شود.
- هیچ اتصال واقعی یا ترافیک مشتری فعال نمی‌شود.
- `concurrent_session_slots` تا زمان اثبات اندازه‌گیری و سقف امن همچنان telemetry-only است.
- `assignment_commitment_slots` با ظرفیت فنی واقعی Cloudflare یکی فرض نمی‌شود.
- هیچ سقف quota از روی حجم بسته یا مدت اشتراک استنتاج نمی‌شود؛ grant باید از Ledger authoritative صادر شود.
- هر PR پیاده‌سازی جداگانه Draft و باز می‌ماند؛ هیچ PR ادغام نمی‌شود مگر با تأیید صریح کاربر.
- CI باید روی SHA نهایی هر PR اجرا و تمام jobهای الزامی با همان SHA موفق شوند.

## معیار عبور از برنامه به پیاده‌سازی

پیش از D1 باید منبع دقیق credential و روابط داده‌ای آن در کد/DB مشخص شود. پیش از D2 باید قرارداد دو مرحله‌ای prepare/start و سیاست failure پس از activation با تست‌های مدل تثبیت شود. هیچ مرحله‌ای نباید با حدس دربارهٔ schema، quota، binding یا وضعیت Cloudflare ادامه یابد.
