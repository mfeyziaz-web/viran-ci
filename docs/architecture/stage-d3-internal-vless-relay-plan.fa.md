# برنامهٔ Stage D3: اتصال داخلی end-to-end از VLESS تا Relay

## وضعیت و دامنه

این PR فقط قرارداد اجرایی و موانع یکپارچه‌سازی D3 را مشخص می‌کند. هدف مرحلهٔ بعدی، ترکیب primitiveهای موجود در یک مسیر داخلی قابل‌آزمایش است؛ نه فعال‌سازی مسیر عمومی مشتری.

D1 احراز هویت credential و D2 آماده‌سازی/شروع Relay سهمیه‌محور را در اجزای جداگانه پیاده کرده‌اند. D2-C نیز تسویهٔ مصرف و بستن امن Coordinator را اضافه کرده است. سبز بودن تست‌های این اجزا به‌تنهایی اثبات نمی‌کند که مسیر end-to-end در Worker آماده است.

## وضعیت واقعی کد در مبنای این برنامه

بررسی SHA مبنای D3 نشان می‌دهد:

- `src/index.ts` هنوز route عمومی VLESS/WebSocket ندارد؛ فقط Telegram، challenge داخلی و health را ثبت می‌کند.
- `parseVlessTcpRequest` در `vless.ts` درخواست TCP را parse می‌کند و payload اولیه بعد از header را جدا می‌سازد؛ UDP و addon پشتیبانی نمی‌شوند.
- `authenticateVlessTcpRequest` در `vless-authentication.ts` UUID را از طریق resolver معتبر credential بررسی می‌کند و هویت credential/subscription/assignment/worker را برمی‌گرداند؛ socket یا quota را لمس نمی‌کند.
- `createVlessAuthenticationRuntime` به D1 و دو keyring مستقل نیاز دارد؛ در نبود یا نامعتبر بودن آن‌ها runtime غیرفعال می‌شود.
- `admitAndStartRelay` در `relay-admission-orchestrator.ts` Admission Saga را اجرا می‌کند، Coordinator و Quota Ledger را authoritative readback می‌کند و فقط سپس bridge را با grant واقعی شروع می‌کند.
- `createPreparedWebSocketTcpBridge` listener و صف محدود را آماده می‌کند و تا دریافت Verified Grant forwarding را آغاز نمی‌کند. این bridge به‌تنهایی Coordinator یا Ledger را فراخوانی نمی‌کند.
- `settleAndCloseRelay` در `relay-terminal-orchestrator.ts` فقط close تمیز peer را می‌پذیرد، usage را تسویه می‌کند و پس از readbackهای معتبر Coordinator را می‌بندد.
- `openCloudflareTcpSocket` مقصد را از طریق DNS و policy بررسی می‌کند و فقط به IP عددی تأییدشده متصل می‌شود؛ اتصال واقعی آن باید پشت adapter تزریق‌پذیر و تست‌های بدون شبکه پوشش داده شود.
- `websocket-upgrade.ts` و `websocket-handshake.ts` هنوز primitiveهای مستقل هستند و handler یکپارچهٔ VLESS/Relay ندارند.
- `ConnectionCoordinatorDO` و `QuotaLedgerDO` پیاده‌سازی شده‌اند، اما در Worker entry یک composition کامل برای انتخاب namespace و stub متناظر با Worker، ساخت adapterهای orchestration و اتصال lifecycle وجود ندارد.
- در interface فعلی Worker entry، binding مربوط به `QUOTA_LEDGER` تعریف شده، اما binding namespace برای `ConnectionCoordinatorDO` در composition اصلی دیده نمی‌شود.
- هیچ منبع اثبات‌شده‌ای برای انتخاب اندازهٔ Byte Grant در سطح runtime نباید از quota بسته، مدت اشتراک یا ظرفیت حدسی استخراج شود.

## هدف D3

یک مسیر داخلی dependency-injected بسازیم که از WebSocket/VLESS ورودی تا Relay سهمیه‌محور و خاتمهٔ امن را به هم متصل کند؛ با این شروط:

1. هیچ route عمومی در `src/index.ts` ثبت نشود.
2. تست‌ها از DOهای ایزوله یا adapterهای deterministic استفاده کنند؛ هیچ ترافیک مشتری یا اتصال خارجی واقعی برقرار نشود.
3. هیچ payloadی، از جمله payload همراه VLESS header، پیش از تأیید قطعی Admission و grant معتبر به TCP یا WebSocket مقصد ارسال نشود.
4. تمام مراحل هویت کامل و یکسان را حمل کنند: credential، subscription، assignment، worker، connection، quota session، source instance، measurement epoch، fencing token و grant.
5. هر نتیجهٔ نامعلوم با readback و retry دقیق همان شناسه‌ها reconcile شود؛ هیچ ظرفیت یا quota با حدس آزاد نشود.
6. مسیر پایان عادی فقط از orchestrator تأییدشدهٔ D2-C عبور کند؛ خطا یا close غیرتمیز uncertain باقی بماند.

## توالی اجرایی الزامی

### 1. پذیرش و handshake

- فقط GET و WebSocket Upgrade معتبر پذیرفته شود.
- بررسی headerهای Connection، Upgrade، نسخه و کلید handshake دقیق باشد.
- سقف تعداد پیام‌های اولیه، اندازهٔ هر پیام، مجموع بافر و timeout مشخص و تست شود.
- پیام‌های متنی، frameهای نامعتبر و دادهٔ بیش‌ازحد بزرگ fail-closed شوند.
- در زمان جمع‌آوری header ناقص، هیچ socket مقصدی باز و هیچ payloadی forward نشود.

### 2. Parse و Auth

- بایت‌های اولیه به‌صورت bounded جمع شوند تا VLESS TCP header کامل شود.
- فقط command TCP و profile بدون addon پذیرفته شود.
- UUID از resolver فعال D1 عبور کند؛ UUID ناشناس، credential revoked/expired، subscription نامعتبر یا assignment/worker نامنطبق رد شود.
- هویت بازگشتی resolver به هویت درخواست و Worker جاری bind شود؛ دادهٔ محرمانهٔ credential/config در پاسخ یا log قرار نگیرد.
- payload اولیه بعد از header جداگانه حفظ شود و در انتها دقیقاً یک‌بار وارد همان مسیر quota-gated شود.

### 3. Destination و آماده‌سازی TCP

- host/port از preflight عبور کند؛ policy فعلی فقط مقصدهای مجاز تعریف‌شده را می‌پذیرد.
- برای hostname، تمام A و AAAA پاسخ‌ها پیش از dial بررسی شوند؛ اگر حتی یک پاسخ ناامن باشد کل پاسخ DNS رد شود.
- socket فقط با IP عددی pin‌شده باز شود؛ هرگز hostname اصلی پس از بررسی دوباره resolve نشود.
- socket تا پیش از Admission فقط آماده باشد؛ هیچ بایت client به آن نوشته نشود.
- failure/timeout در بازکردن socket باید قبل از activation به مسیر امن abort/uncertain موجود متصل شود؛ نباید از close confirmation برای Relayای که شروع نشده استفاده شود.

### 4. هویت و Admission

- connectionId، quotaSessionId، grantId، sourceInstanceId و measurementEpoch در سمت سرور تولید و برای retry همان درخواست ثابت بمانند.
- انتخاب Coordinator بر اساس workerId احراز‌شده انجام شود؛ caller نتواند namespace/Worker دیگری را انتخاب کند.
- ابتدا Coordinator reserve، سپس Quota Ledger admission، سپس Coordinator activation اجرا شود.
- بعد از saga، هر دو DO از منبع authoritative readback شوند و تمام فیلدهای هویت، fencing، state، lease، session و grant با هم تطبیق داده شوند.
- grant فقط از readback واقعی Ledger پذیرفته شود؛ `grantedBytes` سقف Relay است، نه `requestedBytes`.
- سیاست مقدار `requestedBytes`، زمان اعتبار grant و زمان lease باید پیش از پیاده‌سازی runtime مستند و از منبع معتبر تعیین شود. مقدار آن از GB بسته، مدت اشتراک یا حدس ظرفیت استنتاج نشود.
- اگر binding، ledger provisioning، assignment state یا مقدار grant قابل اثبات نیست، مسیر شروع نشود و هیچ fallback آزمایشی/پیش‌فرض وارد runtime نشود.

### 5. Relay

- WebSocket listenerها و TCP streamها پیش از activation آماده شوند، اما pumpها بسته بمانند.
- bridge فقط با Verified Grant ساخته‌شده از readback authoritative شروع شود.
- payload اولیه VLESS و داده‌های بعدی از یک SharedRelayByteBudget مشترک upload + download عبور کنند.
- قبل از هر write/send، سهمیهٔ همان chunk رزرو و فقط prefix پذیرفته‌شده ارسال شود.
- backpressure، صف محدود، grant expiry، quota exhaustion، لغو و race دو جهت تست شوند.
- خطای مبهم write/send هیچ refund ایجاد نکند و Coordinator را آزاد نکند.

### 6. پایان و reconciliation

- نتیجهٔ terminal فقط پس از تکمیل `bridge.done` دریافت شود.
- close تمیز peer و evidence منطبق با connectionId/fencingToken لازم است.
- برای close تمیز، `settleAndCloseRelay` اجرا و readback دقیق Quota Ledger و Coordinator انجام شود.
- برای abnormal close، TCP EOF، WebSocket error، timeout یا نتیجهٔ مبهم، grant در صورت امکان uncertain شود و Coordinator occupied باقی بماند.
- هیچ مسیر مستقیم یا میان‌بری به `confirmConnectionClose` مجاز نیست.
- گزارش usage باید دقیقاً bytesUp + bytesDown باشد و replay با همان reportId/payload انجام شود.

## موانع و تصمیم‌های لازم پیش از کدنویسی

1. **Coordinator binding و routing:** نام binding، انتخاب DO stub بر اساس Worker ID و قرارداد adapter باید مشخص شود. این مورد در composition فعلی Worker entry کامل نیست.
2. **Quota Ledger provisioning:** باید ثابت شود Ledger متناظر با Subscription چگونه ایجاد/بارگذاری و وضعیت آن از D1/Outbox به‌روز می‌شود؛ runtime نباید state آزمایشی یا ledger خالی بسازد.
3. **Grant sizing policy:** منبع مجاز برای requestedBytes، مدت grant و reporting cutoff باید مشخص شود. تا آن زمان مسیر runtime نباید عدد دلخواه انتخاب کند.
4. **Assignment/Worker binding:** باید اثبات شود credential resolver و assignment فعال به همان Worker مقصدی متصل‌اند که Coordinator برای آن انتخاب می‌شود.
5. **Socket lifecycle:** اتصال TCP قبل از activation آماده می‌شود؛ رفتار close/cleanup در خطاهای قبل و بعد از activation باید با failure-injection مشخص شود.
6. **Bounded first-message buffering:** header ممکن است چند frame باشد؛ سقف حافظه و timeout باید با semantics bridge هماهنگ شود تا payload اولیه دوباره‌شماری یا دور زده نشود.
7. **Clock policy:** زمان‌های admission، grant، lease و close باید منبع و محدودهٔ معتبر یکسان داشته باشند؛ اختلاف ساعت و تأخیر readback fail-closed شود.

## بستهٔ PRهای پیشنهادی

- **D3-A — Runtime composition contract:** قرارداد bindingها، DO stubها، provisioning، grant policy و dependency interfaces؛ بدون route.
- **D3-B — Internal request pipeline:** handshake محدود، VLESS bounded parser، Auth و destination validation با dependencyهای fake؛ بدون socket یا Relay واقعی.
- **D3-C — Admission-to-prepared-socket integration:** آماده‌سازی TCP و WebSocket، Coordinator/Quota Admission و readback کامل؛ اثبات عدم عبور payload قبل از activation.
- **D3-D — End-to-end gated Relay:** start bridge با grant واقعی از readback، payload اولیه و هر دو جهت تحت quota مشترک، terminal orchestrator و reconciliation.
- **D3-E — Failure-injection and security audit:** تست تمام مرزهای await، replay، concurrency، DNS، quota، fencing، close و محدودیت حافظه.

هر PR مستقل Draft/open/unmerged باقی می‌ماند و CI باید روی SHA نهایی خودش کاملاً سبز شود. این تقسیم‌بندی قابل اصلاح است اگر بررسی interfaceها مانع جدیدی نشان دهد.

## ماتریس پذیرش اجباری

- handshake نامعتبر، VLESS ناقص/چندتکه/malformed و پیام بزرگ‌تر از حد.
- UUID ناشناس، credential غیرفعال، expiry و تعارض subscription/assignment/worker.
- DNS دارای پاسخ خصوصی/رزروشده در یکی از خانواده‌ها، resolver error و تغییر پاسخ.
- socket open failure قبل از activation و اثبات عدم ارسال payload.
- خطای قطعی و پاسخ گم‌شده در reserve، quota admission، activation و readback.
- stale fencing token، Worker/Assignment/Subscription اشتباه و grant متعلق به Session دیگر.
- grant با grantedBytes کمتر از requestedBytes و expiry نزدیک به lease.
- اثبات صفر write/send قبل از admission active و grant معتبر.
- payload اولیه، chunkهای بزرگ، یک بایت قبل/روی/بعد مرز grant و رقابت upload/download.
- queue overflow، backpressure، cancellation، quota exhaustion و grant expiry.
- close تمیز، close غیرتمیز، TCP EOF، error و از دست رفتن پاسخ settlement/close.
- retry دقیق با command/report ID ثابت و جلوگیری از Session/Grant/Connection تکراری.
- حفظ quota و slot در هر وضعیت نامعلوم؛ آزادسازی فقط با readback معتبر.
- عدم افشای UUID، config، email، Cloudflare account identifier، secret یا payload در log/response.

## حفاظ‌های ثابت

- هیچ route عمومی VLESS/WebSocket در D3 فعال نمی‌شود.
- هیچ secret، production binding، D1 migration، Cloudflare resource، webhook، cron یا deployment ایجاد/تغییر نمی‌شود.
- هیچ ترافیک مشتری یا probe شبکهٔ زنده اجرا نمی‌شود.
- هیچ ادعای ظرفیت فنی Cloudflare از تعداد Sessionهای آزمایش‌شده استنتاج نمی‌شود.
- WireGuard خارج از دامنه است.
- هیچ PR ادغام نمی‌شود مگر با تأیید صریح کاربر.
