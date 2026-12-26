# ممیزی پنجره‌های شکست و بازیابی بین D1، Durable Objects و Provider

**وضعیت:** سند طراحی/ممیزی در PR110؛ بدون تغییر Runtime.  
**مبنای ممیزی:** کد فعلی Provisioning Journal، Provisioner Replay DO، Connection Coordinator DO/Model، Quota Ledger DO و تست‌های متناظر در شاخه PR110.  
**هدف:** مشخص‌کردن اینکه پس از crash، timeout یا پاسخ مبهم کدام سیستم مرجع است، چه چیزی قابل تکرار است و چه چیزی باید uncertain بماند.

## ۱. یافته‌های قطعی از کد فعلی

### ۱.۱ Provisioning Journal در D1

- Journal فعلی برای هر binding یک رکورد دارد و مقادیر Secret را نمی‌پذیرد؛ فقط digest مجاز است.
- `claimDataPlaneProvisioningStep` با UPDATE شرطی، وضعیت را از planned/failed به applying می‌برد.
- نتیجه Provider در مرحله بعد به applied، failed یا outcome_unknown تبدیل می‌شود.
- outcome_unknown به‌صورت پیش‌فرض قابل claim مجدد نیست.
- reconciliation فعلی فقط confirmed_absent را می‌پذیرد و به planned برمی‌گرداند؛ مشاهده صرف وجود Secret با مقدار write-only، برابری مقدار را اثبات نمی‌کند.
- در صورت crash بعد از claim و قبل از ثبت نتیجه، رکورد می‌تواند در applying باقی بماند؛ مسیر recovery خودکار برای این وضعیت در API فعلی دیده نمی‌شود.
- Journal فعلی برای provisioning bindingهاست؛ این سند آن را معادل Command Journal عمومی Provider RPC نمی‌داند.

### ۱.۲ Provisioner Replay DO

- nonce replay در یک DO پایدار و با transactionSync کنترل می‌شود.
- کلید یکتایی فعلی ترکیب provisionerId + audienceWorkerId + keyId + nonce است.
- این Store فقط nonce درخواست HTTP را مصرف می‌کند؛ commandId، payloadHash عملیاتی، نتیجه اثر Provider یا readback را نگه نمی‌دارد.
- بنابراین از Replay Store نمی‌توان به‌تنهایی نتیجه فرمان را بازیابی کرد.

### ۱.۳ Connection Coordinator DO

- رکورد اتصال و command receipt در یک transactionSync نوشته می‌شوند.
- receipt شامل commandId، commandType، payloadHash، connectionId و snapshot نتیجه است.
- مدل فرمان، همان commandId با type/hash متفاوت را conflict می‌داند و همان فرمان با type/hash یکسان را replay می‌کند.
- این الگو برای اثرات داخلی Coordinator مفید است؛ اما command receipt آن، اثر خارجی Provider یا وضعیت Quota Ledger را اثبات نمی‌کند.
- fencingToken اتصال در مدل اتصال وجود دارد؛ این توکن جایگزین سه نسل Provider/Worker/Assignment طراحی‌شده در RPC نیست.

### ۱.۴ Quota Ledger DO

- هر transition در تراکنش داخلی DO اجرا می‌شود و writeState وضعیت Ledger و رویداد Outbox را در همان مرز داخلی ثبت می‌کند.
- Grant و Session شناسه‌های پایدار دارند؛ گزارش settlement دارای reportId است و Grant به گزارش یکتا متصل می‌شود.
- متدهای عمومی DO فعلی برای admission/session/grant/settlement پارامتر commandId عمومی Provider RPC ندارند.
- در نتیجه شناسه‌های دامنه‌ای Grant/Session/Report می‌توانند به تشخیص تکرار در منطق دامنه کمک کنند، اما نباید بدون ممیزی هر transition به‌عنوان command journal عمومی تلقی شوند.
- Outbox مرز انتشار وضعیت از DO به D1 را پوشش می‌دهد؛ تحویل Outbox و projection در D1 تراکنش اتمیک مشترک با DO نیست.

## ۲. اصل معماری بازیابی

برای هر اثر، یک **مالک حقیقت (Authority)** و یک **شناسه پایدار اثر** تعیین می‌شود. هیچ سامانه‌ای با مشاهده وضعیت سامانه دیگر، به‌تنهایی مالکیت آن اثر را به دست نمی‌آورد.

- D1 Control Plane: intent تجاری، Registry، نسل‌های مجاز، Assignment و orchestration.
- Provider Worker: اثر محلی Provision/Drain/Revoke و readback همان منبع.
- Connection Coordinator DO: رزرو/فعال‌سازی/بستن slot اتصال در Worker.
- Quota Ledger DO: Session، Grant، رزرو/مصرف و settlement سهمیه.
- Outbox: انتقال قابل‌تکرار رویدادها؛ نه مرجع نهایی اثر خارجی.
- Replay DO: جلوگیری از پذیرش دوباره nonce؛ نه وضعیت اجرای command.

**قاعده عمومی:** اگر دو Authority با هم ناسازگارند یا پاسخ یک طرف نامعلوم است، وضعیت به uncertain/reconciliation می‌رود. Timeout، گذشت زمان یا نبود رکورد در یک projection مجوز اعلام موفقیت/شکست یا آزادسازی منابع نیست.

## ۳. ماتریس پنجره‌های شکست

| پنجره شکست | وضعیت ممکن | منبع حقیقت برای readback | اقدام امن | اقدام ممنوع |
|---|---|---|---|---|
| قبل از ثبت intent در D1 | فرمانی وجود ندارد، یا commit نتیجه‌اش برای caller نامعلوم است | D1 با commandId | خواندن D1؛ اگر intent موجود است همان را ادامه بده | ساخت commandId جدید بدون بررسی قبلی |
| بعد از ثبت intent، قبل از dispatch | intent durable، Provider هنوز ممکن است بی‌خبر باشد | D1 Journal + Provider readback | dispatch همان commandId تا قبل از expiry و با fencing معتبر | حذف intent یا تغییر payload همان commandId |
| بعد از ارسال، قبل از دریافت پاسخ | Provider ممکن است اثر را اجرا کرده باشد | Provider command journal/readback | وضعیت uncertain؛ query همان commandId با درخواست تازه و nonce جدید | اجرای commandId جدید برای همان اثر |
| Provider اثر را انجام داده، پاسخ گم شده | اثر محلی انجام شده، Control Plane نامطلع | Provider durable journal + readback منبع | همان commandId/hash را بازیابی کن؛ نتیجه را با readback تأیید کن | اجرای دوباره effect بر اساس timeout |
| Provider پاسخ success داده، ثبت D1 شکست خورده | Provider انجام داده؛ D1 قدیمی است | Provider journal/readback و D1 intent | D1 را با نتیجه اثبات‌شده reconcile کن | تکرار effect یا تغییر نسل برای دور زدن |
| D1 ثبت success کرده، پاسخ به caller گم شده | D1 نتیجه را ثبت کرده | D1 Journal | خواندن همان commandId و بازگرداندن نتیجه | ایجاد فرمان دوم |
| Provider و D1 هر دو پاسخ دارند ولی target/fencing متفاوت است | نتیجه متناقض یا stale | Registry و epochهای authoritative + Provider readback | quarantine/reconciliation؛ حفظ وضعیت محافظه‌کارانه | انتخاب نتیجه جدیدتر صرفاً بر اساس زمان |
| nonce در Replay DO مصرف شده، ولی command هنوز journal نشده | درخواست HTTP replay شده؛ وضعیت command ممکن است نامعلوم باشد | Command Journal و Provider readback، نه Replay DO | درخواست وضعیت با nonce جدید؛ اگر intent نبود، تحلیل اثر پیش از تصمیم | استفاده دوباره از nonce یا فرض اینکه command اجرا نشده |
| Outbox در DO ثبت شده، D1 projection به‌روز نشده | DO مرجع؛ D1 عقب‌مانده | DO Outbox و revision/event identity | redelivery idempotent و projection با revision کنترل‌شده | بازنویسی وضعیت DO از D1 قدیمی |
| D1 projection به‌روز شده، ack Outbox در DO ثبت نشده | projection ممکن است انجام شده باشد؛ event هنوز pending است | eventId/revision در D1 و DO | replay همان event و dedupe در projection | ایجاد event تازه برای همان transition |
| Coordinator slot رزرو شده، Quota admission نامعلوم است | ممکن است slot و Session/Grant در دو وضعیت متفاوت باشند | هر DO فقط برای وضعیت خودش | readback مستقل هر دو؛ تا حل ابهام Gate بسته بماند | آزادسازی slot یا reservation بر اساس حدس |
| Quota Grant صادر شده، Coordinator activation نامعلوم است | Grant ممکن است reservation سهمیه داشته باشد؛ اتصال فعال نامعلوم | Quota Ledger و Coordinator جداگانه | readback؛ عدم شروع Relay تا تأیید هر دو طبق G3 | شروع payload یا settle/release بدون evidence |
| Gate ticket صادر شده، تکمیل ticket نامعلوم است | admission ممکن است در مرحله میانی باشد | Admission Gate ticket journal + Coordinator + Ledger | resolve همان ticket و تمام اثرات قبلی | صدور ticket جایگزین یا بازگشایی Gate با timeout |
| revoke/drain Provider انجام شده، terminal evidence برای اتصال موجود نیست | Provider ممکن است اتصال را قطع کرده یا نکرده باشد | شواهد اتصال/Coordinator و Grant مستقل | اتصال و منابع را uncertain نگه دار؛ lifecycle جداگانه | settle Grant یا آزادسازی Coordinator با صرف revoke response |
| crash پس از D1 applying در Provisioning Journal | claim وجود دارد، اثر Provider نامعلوم | Provider resource readback و journal | مسیر recovery صریح لازم است؛ تا آن زمان blocked/unknown | retry خودکار applying قدیمی |
| Secret موجود است ولی مقدار write-only قابل خواندن نیست | presence معلوم، equality نامعلوم | قابلیت readback امن Provider یا challenge معتبر | present_unverifiable؛ حفظ uncertain | اعلام applied فقط از روی presence |

## ۴. سناریوهای دقیق چندسامانه‌ای

### ۴.۱ Admission: Coordinator و Quota Ledger

G3 می‌گوید Relay فقط بعد از readback معتبر Coordinator و Grant مثبت و تکمیل Gate ticket مجاز است. این ترتیب، تراکنش اتمیک بین سه DO ایجاد نمی‌کند.

هر اثر باید شناسه پایدار خودش را داشته باشد:

- Gate ticket ID برای admission serialization؛
- Coordinator commandId + payloadHash برای slot transition؛
- Session ID و Grant ID برای Ledger domain effects؛
- correlationId مشترک فقط برای اتصال audit، نه برای idempotency به‌تنهایی.

Recovery باید هر Authority را جدا بخواند و یک تصمیم هماهنگ orchestration بسازد. اگر Coordinator رزرو دارد و Ledger نتیجه نامعلوم است، slot را آزاد نکن. اگر Ledger Grant دارد و Coordinator هنوز active نیست، Relay را شروع نکن و Grant را فقط با قواعد معتبر Ledger/terminal evidence حل کن. Gate بسته می‌ماند تا تمام ticketهای پیشین تعیین تکلیف شوند.

### ۴.۲ Provider Provision و Assignment

Provision یک effect خارجی/remote است. D1 intent قبل از dispatch ثبت می‌شود. Provider باید command journal durable محلی داشته باشد که commandId/hash، target و fencing را قبل از effect claim کند.

اگر Provider فقط پاسخ HTTP بدهد و journal/readback نداشته باشد، پاسخ گم‌شده قابل تمایز از «اثر انجام شده ولی پاسخ گم شده» نیست؛ در این حالت اجرای خودکار دوباره امن نیست. Provider RPC برای عملیات mutation باید پیش از فعال‌سازی این قابلیت، command journal و readback قابل اتکا داشته باشد.

### ۴.۳ Worker drain/revoke و اتصالات موجود

Drain/Revocation Worker از admission جدید جلوگیری می‌کند؛ اما وضعیت هر Assignment/Connection/Grant باید مستقل تعیین تکلیف شود. Provider می‌تواند گزارش دهد که credential revoke شده یا Worker draining است، اما این گزارش به‌تنهایی ثابت نمی‌کند همه اتصال‌های موجود terminal شده‌اند.

برای هر اتصال، evidence معتبر لازم است؛ در نبود evidence، Grant و Coordinator capacity در حالت uncertain باقی می‌مانند. این قاعده از G6 و D7 ناشی می‌شود.

## ۵. شکاف‌های پیاده‌سازی فعلی که باید قبل از RPC runtime بسته شوند

1. **Command Journal عمومی وجود ندارد:** Provisioning Journal فعلی binding-step journal است و Replay DO فقط nonce نگه می‌دارد. هیچ‌کدام جای Command Journal Provider RPC را نمی‌گیرند.
2. **Applying recovery ناقص است:** در Provisioning Journal رکورد applying پس از crash مسیر recovery تعریف‌شده در API فعلی ندارد؛ باید distinguish شود که dispatch انجام شده یا نه.
3. **Provider readback contract هنوز اجرایی نیست:** هر operation mutation باید query status/readback با commandId و resource target مشخص داشته باشد.
4. **Provider effect idempotency باید اثبات شود:** command journal باید قبل از effect claim durable داشته باشد؛ effect خارجی باید با idempotency key یا readback/reconcile قابل بازیابی باشد.
5. **Cross-DO saga هنوز کامل نیست:** Gate، Coordinator و Ledger تراکنش مشترک ندارند. برای هر مرز باید deterministic command IDs، readback، uncertain state و recovery owner تعریف شود.
6. **Quota Ledger command envelope عمومی ندارد:** شناسه‌های Session/Grant/Report دامنه‌ای هستند؛ پیش از استفاده به‌عنوان idempotency command باید تمام duplicate/conflict cases و payload binding در مدل و تست اثبات شوند.
7. **D1 projection revision fencing:** Outbox consumer باید event identity و revision را در برابر replay، out-of-order delivery و projection عقب‌مانده کنترل کند.
8. **Retention:** retention هر journal/receipt باید از حداکثر retry، expiry فرمان، بازه reconciliation و نیاز audit مشتق شود؛ پاک‌سازی نباید idempotency را در بازه مجاز از بین ببرد.
9. **Clock policy:** زمان ایجاد/expiry برای command، nonce freshness و leaseهای domain جدا هستند؛ یک clock policy جایگزین دیگری نیست. skew یا timestamp نامعتبر باید fail closed کند.
10. **Manual recovery:** عملیات دستی باید command جدید با رابطه supersedes و دلیل audit داشته باشد؛ تغییر مستقیم وضعیت یا حذف uncertain ممنوع.

## ۶. قرارداد پیشنهادی برای Recovery Coordinator

یک Recovery Coordinator مرکزی می‌تواند orchestration را انجام دهد، اما نباید مالک حقیقت Provider یا DOها شود.

برای هر operation:

1. intent immutable و snapshot policy/fencing در D1 ثبت شود.
2. قبل از dispatch، commandId، payloadHash و target نهایی شوند.
3. Provider/DO command journal همان command را durable claim کند.
4. effect انجام شود و receipt محلی ثبت شود.
5. Control Plane با همان commandId وضعیت را بخواند؛ readback برای effectهای حساس الزامی است.
6. D1 فقط پس از evidence سازگار transition نهایی را ثبت کند.
7. اگر هر مرحله مبهم است، operation در uncertain بماند و worker recovery با backoff/lease صرفاً تلاش برای readback انجام دهد؛ lease به‌تنهایی مجوز تکرار effect نیست.
8. هر superseding command باید نسل بالاتر معتبر داشته باشد و با intent قبلی مرتبط باشد؛ نسل بالاتر بدون readback/fencing، ابهام قبلی را پاک نمی‌کند.

Recovery worker می‌تواند چند بار query بفرستد؛ اما نباید صرفاً به‌خاطر گذشت زمان، effect را دوباره اجرا کند یا منابع را آزاد کند.

## ۷. حداقل fault-injection tests پیش از هر Runtime RPC

- crash قبل از D1 intent commit؛
- crash پس از intent commit و قبل از dispatch؛
- Provider effect موفق و response drop؛
- Provider response success و D1 commit failure؛
- دو dispatch هم‌زمان با commandId/hash یکسان؛
- commandId یکسان با hash یا target متفاوت؛
- crash پس از Provider journal claim و قبل از effect؛
- crash پس از effect و قبل از Provider receipt؛
- retry پس از expiresAt؛
- replay nonce با commandId یکسان ولی nonce جدید؛
- replay همان nonce با commandId متفاوت؛
- D1 Outbox projection قبل از ack و ack قبل از readback؛
- Coordinator رزرو موفق و Quota Ledger timeout؛
- Quota Grant موفق و Coordinator activation timeout؛
- Gate ticket نامعلوم با دو admission هم‌زمان؛
- Provider revoke success بدون terminal connection evidence؛
- stale Provider/Worker/Assignment epoch پس از restart؛
- دو recovery worker هم‌زمان؛
- journal/receipt retention و retry در مرز expiry؛
- Registry unavailable یا key revoked در میانه reconciliation.

هر تست باید state هر Authority را پس از restart جداگانه بخواند و اثبات کند که هیچ اثر تکراری، release بی‌مدرک یا عبور Relay قبل از readback رخ نداده است.

## ۸. گیت‌های باقی‌مانده

- [x] تفاوت Provisioning Journal، Request Replay Store و Coordinator command receipt مشخص شد.
- [x] تراکنش داخلی Coordinator از تراکنش داخلی Quota Ledger تفکیک شد.
- [x] پنجره‌های D1 ↔ Provider و DO ↔ DO فهرست شدند.
- [x] اصل uncertain و منع retry کور/آزادسازی حدسی ثبت شد.
- [ ] قرارداد durable Provider Command Journal و operation-specific readback نهایی شود.
- [ ] برای هر operation، idempotency key و اثر قابل تکرار یا روش reconciliation دقیق تعریف شود.
- [ ] Recovery ownership و transitionهای cross-DO برای Admission/Assignment جداگانه formalize شوند.
- [ ] Outbox projection ordering/dedupe و retention در تست‌ها اثبات شود.
- [ ] fault-injection tests در Runtime هدف اجرا شوند.
- [ ] بعد از بستن موارد بالا، JSON Schema و Test Vectors نهایی شوند.

## ۹. مرز ایمنی

- این سند فقط ممیزی Source و طراحی معماری است.
- هیچ Runtime، تست، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا منبع Cloudflare تغییر نکرده است.
- هیچ Deploy، Production activation یا PR merge انجام نشده است.
- اعداد retention/expiry/retry/clock-skew جدیدی تصویب یا فرض نشده‌اند.
