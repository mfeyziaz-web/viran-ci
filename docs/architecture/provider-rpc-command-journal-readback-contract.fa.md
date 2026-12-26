# قرارداد Durable Provider Command Journal و Readback اختصاصی عملیات

**وضعیت:** سند طراحی در PR110؛ برای بازبینی معماری.  
**دامنه:** Control Plane ↔ Capacity Provider؛ تکمیل‌کننده اسناد RPC، هویت/audience/fencing، ماتریس مجوز و ممیزی شکست بین‌سامانه‌ای.  
**محدودیت اجرا:** این سند هیچ Runtime، تست، JSON Schema اجرایی، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا منبع Cloudflare ایجاد یا تغییر نمی‌دهد.

## ۱. مسئله و تصمیم معماری

Provider RPC برای عملیات تغییردهنده وضعیت به یک Command Journal پایدار در خود Provider نیاز دارد. Request Replay Store فعلی فقط nonce درخواست HTTP را مصرف می‌کند و Provisioning Journal فعلی دفتر مراحل provisioning در Control Plane است؛ هیچ‌کدام وضعیت اجرای فرمان Provider را ثبت و بازیابی نمی‌کنند.

**تصمیم طراحی:** برای هر Provider، یک Journal محلی و durable وجود خواهد داشت که مرجع وضعیت اجرای command در همان Provider است. Control Plane نیز intent و وضعیت orchestration را در Journal خودش نگه می‌دارد. این دو Journal مستقل‌اند و هیچ‌کدام جای دیگری را نمی‌گیرد.

- Control Plane Journal: چه فرمانی مجاز و صادر شده، برای کدام target و با کدام نسل/سیاست.
- Provider Command Journal: همان فرمان در Provider دریافت، claim، اجرا، readback و نهایی شده یا هنوز مبهم است.
- Resource Readback: وضعیت واقعی منبع هدف؛ برای عملیات حساس، صرف ثبت succeeded در Journal به‌تنهایی کافی نیست.
- Request Replay Store: جلوگیری از پذیرش دوباره nonce؛ خارج از چرخه عمر command باقی می‌ماند.

این طراحی exactly-once را وعده نمی‌دهد. در مرز Journal و اثر خارجی، exactly-once بدون تراکنش مشترک یا idempotency/readback قابل اثبات نیست. هدف، جلوگیری از اثر تکراری، حفظ وضعیت uncertain و بازیابی قطعی در صورت وجود شواهد کافی است.

## ۲. هویت و دامنه یکتایی

هر command باید پیش از dispatch در Control Plane intent پایدار داشته باشد و همان شناسه در تمام retryهای همان intent حفظ شود.

### ۲.۱ کلید منطقی command

شناسه اصلی commandId سراسری و غیرقابل‌تغییر است. رکورد Provider علاوه بر آن، scope مالکیت را ثبت می‌کند:

- providerId
- workerId در عملیات Worker-scoped
- assignmentId مستعار در عملیات Assignment-scoped
- sourceInstanceId و keyId دریافت‌کننده/اجراکننده
- operation و contractVersion
- payloadHash از بایت‌های خام body امضاشده
- target canonical و پارامترهای اثر
- fencing tuple متناسب با scope: providerSecurityEpoch، workerLifecycleGeneration و/یا assignmentGeneration
- زمان‌های issuedAt و expiresAt
- correlationId صرفاً برای اتصال audit، نه برای idempotency

کلیدهای بالا باید به‌صورت immutable ثبت شوند. commandId به‌تنهایی کافی نیست؛ hash، operation، target و fencing نیز باید تطبیق داشته باشند.

### ۲.۲ رفتار duplicate و conflict

| ورودی | رفتار الزامی |
|---|---|
| همان commandId، hash، operation، target و fencing | بازگرداندن وضعیت/نتیجه قبلی؛ بدون ایجاد effect جدید |
| همان commandId با hash متفاوت | conflict قطعی؛ بدون effect |
| همان commandId با operation یا target متفاوت | conflict قطعی؛ بدون effect |
| همان commandId با fencing متفاوت | conflict قطعی؛ فرمان جدید لازم است |
| nonce جدید با همان commandId و envelope معتبر | بازیابی همان command؛ nonce فقط در Replay Store جداگانه بررسی می‌شود |
| nonce تکراری | رد درخواست HTTP طبق Replay Store؛ هیچ استنتاجی درباره وضعیت command مجاز نیست |
| command منقضی | effect جدید پذیرفته نمی‌شود؛ readback وضعیت قبلی با درخواست تازه و nonce جدید مجاز است |

یک command جدید برای دور زدن وضعیت uncertain ممنوع است. اگر عملیات جایگزین واقعاً لازم باشد، باید پس از تعیین تکلیف یا ثبت رابطه supersedes، با intent و commandId جدید و fencing معتبر صادر شود.

## ۳. مدل داده مفهومی Journal

این بخش مدل منطقی است، نه DDL یا schema اجرایی.

### ۳.۱ فیلدهای immutable

- commandId
- contractVersion, operation, messageType
- callerServiceId, callerKeyId
- providerId, workerId?, assignmentId?, sourceInstanceId
- targetKind, targetId, targetGeneration
- providerSecurityEpoch?, workerLifecycleGeneration?, assignmentGeneration?
- payloadHash, requestBodyDigest
- issuedAt, expiresAt
- policySnapshotRef و authorizationDecisionRef
- createdAt

مقادیر Secret، private key، credential خام، محتوای اتصال، هویت مشتری، Telegram ID، ایمیل، Wallet و داده پرداخت نباید در Journal یا audit ذخیره شوند. فقط reference یا digest مجاز و ضروری نگهداری شود.

### ۳.۲ فیلدهای mutable با تاریخچه append-only

- state
- stateRevision افزایشی
- claimOwner یا شناسه اجرای موقت، در صورت نیاز
- claimGeneration برای fencing اجرای هم‌زمان
- attemptCount و زمان آخرین تلاش
- effectReference مستعار/غیرحساس
- providerResultCode و نتیجه عمومی محدودشده
- readbackState, readbackEvidenceRef, readbackObservedAt
- lastErrorClass بدون داده حساس
- updatedAt

هر تغییر state باید transition record append-only داشته باشد: state قبلی/جدید، revision، actor/service، علت دسته‌بندی‌شده، commandId و reference شواهد. بازنویسی بی‌ردپای تاریخچه ممنوع است.

### ۳.۳ نتیجه و شواهد

Journal باید بین سه مفهوم تمایز بگذارد:

1. **Execution receipt:** Provider چه مرحله‌ای را انجام داده است.
2. **Resource readback:** منبع واقعی هدف در لحظه مشاهده چه وضعیتی دارد.
3. **Control Plane acceptance:** آیا نتیجه با intent، Registry، نسل‌ها و policy مرکزی سازگار است.

این سه را نباید در یک boolean مانند success ادغام کرد. پاسخ Provider باید status و reference شواهد را جداگانه ارائه کند؛ Control Plane خودش تصمیم پذیرش نهایی را می‌گیرد.

## ۴. ماشین حالت Provider Command Journal

حالت‌های مفهومی پیشنهادی:

| State | معنا | مجاز به چه کاری است؟ |
|---|---|---|
| received | درخواست امضاشده دریافت شده، هنوز claim نشده | بررسی Registry، مجوز، expiry و envelope |
| rejected | رد قطعی پیش از effect | فقط read-only audit؛ effect ممنوع |
| claimed | commandId به‌صورت اتمیک برای اجرای یک intent claim شده | بررسی fencing و آماده‌سازی adapter |
| effect_pending | اجرای اثر ممکن است شروع نشده یا شروع آن نامعلوم باشد | فقط recovery/readback؛ نه اجرای موازی |
| effect_applied_unverified | adapter ادعای اعمال اثر دارد، اما readback کامل نیست | readback اختصاصی |
| reconciling | recovery فعال است | فقط query و اقدام مجاز recovery همان command |
| succeeded | effect و readback لازم با همان target/fencing سازگارند | replay نتیجه؛ بدون effect مجدد |
| failed_terminal | عدم اثر یا شکست نهایی با شواهد معتبر اثبات شده | replay نتیجه؛ فرمان جدید فقط با intent جدید |
| uncertain | شواهد برای success یا failure کافی نیست | query/reconciliation؛ آزادسازی یا effect جایگزین ممنوع |

قواعد انتقال:

- received → rejected فقط برای رد قطعی قبل از effect.
- received → claimed با claim اتمیک و یکتایی commandId.
- claimed → effect_pending قبل از عبور به adapter اثرگذار.
- effect_pending → effect_applied_unverified فقط با receipt معتبر adapter.
- هر crash/timeout/پاسخ گم‌شده پس از نقطه‌ای که اثر ممکن است شروع شده باشد، به uncertain یا مسیر reconciling می‌رود؛ نه failed_terminal.
- effect_applied_unverified → succeeded فقط پس از readback الزامی و تطبیق کامل.
- reconciling → succeeded یا failed_terminal فقط با evidence کافی؛ در غیر این صورت uncertain.
- terminal state با پاسخ دیررس یا نسل قدیمی عقب‌گرد نمی‌کند.
- rejected، succeeded و failed_terminal برای همان commandId دوباره اجرا نمی‌شوند.
- انقضای command مجوز پاک‌کردن Journal یا تبدیل uncertain به terminal نیست.

## ۵. Claim اتمیک و رقابت اجراکننده‌ها

Provider باید برای claim و تغییر state از یک مرز atomic محلی استفاده کند؛ دو اجرای هم‌زمان با commandId یکسان نباید هر دو مجاز به اجرای effect شوند.

الزامات:

1. درج/claim commandId و بررسی hash/target/fencing در یک عملیات اتمیک یا CAS معتبر انجام شود.
2. هر claim یک claimGeneration افزایشی یا معادل fencing داشته باشد؛ اجرای قدیمی پس از واگذاری claim نتواند state را عقب ببرد.
3. اجرای دوم با همان commandId و همان payload نتیجه/وضعیت موجود را دریافت کند و به‌جای اجرای موازی، وضعیت را query کند.
4. همان commandId با هر اختلاف immutable conflict است.
5. قفل موقت یا lease فقط هماهنگی اجراکننده‌هاست؛ انقضای آن به‌تنهایی ثابت نمی‌کند effect انجام نشده است.
6. recovery پس از claim منقضی‌شده ابتدا باید وضعیت adapter و resource را بخواند. فقط در صورت اثبات عدم اثر و معتبر بودن همان intent/fencing می‌تواند همان command را ادامه دهد.
7. اگر adapter امکان idempotency key ندارد و readback نیز نمی‌تواند عدم اثر را اثبات کند، command باید uncertain بماند.

## ۶. قرارداد عمومی Readback

Readback یک query مستقل و بدون اثر است. درخواست آن باید commandId اصلی، target اصلی و شناسه correlation را داشته باشد؛ درخواست HTTP جدید nonce تازه دارد، ولی commandId تغییر نمی‌کند.

### ۶.۱ نتیجه‌های استاندارد readback

| نتیجه | معنی | پیامد |
|---|---|---|
| matching | اثر/منبع با command، target، hash و نسل مورد انتظار تطبیق دارد | می‌تواند evidence موفقیت باشد، مشروط به الزامات operation |
| absent_authoritative | منبع معتبر و کامل ثابت می‌کند اثر وجود ندارد | ممکن است اجازه ادامه همان command را بدهد، نه ساخت command جدید |
| present_conflict | منبع وجود دارد ولی target/config/generation با intent نمی‌خواند | quarantine و uncertain؛ اصلاح خودکار ممنوع |
| present_unverifiable | حضور منبع دیده می‌شود ولی برابری محتوا/credential قابل اثبات نیست | uncertain؛ presence معادل success نیست |
| stale | شواهد مربوط به revision/sequence/generation قدیمی است | برای پذیرش وضعیت فعلی کافی نیست |
| incomplete | بخشی از شواهد یا scope قابل مشاهده نیست | uncertain |
| unavailable | منبع readback در دسترس نیست | uncertain؛ timeout شکست قطعی نیست |

Readback باید این اطلاعات را در صورت کاربرد برگرداند:

- commandId و payloadHash مرجع
- operation و target دقیق
- Provider/Worker/Assignment generation مشاهده‌شده
- resource identity مستعار
- resource state و revision/sequence
- observedAt و freshness metadata
- evidence type و completeness
- وضعیت تطبیق: matching/absent/conflict/unverifiable/stale/incomplete/unavailable

هیچ response نباید Secret یا credential خام را برگرداند. برای مقایسه داده محرمانه، فقط digest امن و سازوکار اثبات‌شده مجاز است؛ digest نیز نباید از داده کم‌entropy به شکلی ساخته شود که امکان حدس‌زدن credential را بدهد.

## ۷. ماتریس Readback اختصاصی هر Operation

### ۷.۱ provider.describe

- **هدف:** تشخیص هویت Provider و نسخه/قابلیت پروتکل.
- **Readback:** Provider ID ثبت‌شده، Source Instance، نسخه contract، keyId فعال و capability set.
- **Evidence موفق:** نگاشت Registry و امضای پاسخ با هویت/کلید معتبر، بدون اختلاف Provider.
- **عدم موفقیت:** هویت مبهم، پاسخ امضانشده، نسخه ناسازگار یا key revoked؛ Provider نباید eligible شود.

### ۷.۲ worker.capabilities.get

- **هدف:** مشاهده capabilityهای یک Worker مشخص.
- **Readback:** audience دقیق Worker، capability revision، Source Instance و زمان مشاهده.
- **Evidence موفق:** Worker در Provider Registry همان Provider باشد و پاسخ به همان audience امضا شده باشد.
- **محدودیت:** capability اعلام‌شده به‌تنهایی اثبات عملیاتی بودن یا ظرفیت نیست.

### ۷.۳ worker.health.challenge و worker.health.report

- **هدف:** بررسی مسیر و وضعیت سلامت.
- **Readback:** challenge ID، Worker/Source identity، نتیجه probe، observedAt و freshness.
- **Evidence موفق:** challenge تازه، پاسخ امضاشده، مسیر هدف صحیح و بدون تناقض با generation جاری.
- **محدودیت:** یک پاسخ health مثبت جایگزین observation period، ظرفیت واقعی یا معیارهای کیفیت مصوب نمی‌شود. گزارش stale یا sequence-gap سلامت مثبت محسوب نمی‌شود.

### ۷.۴ worker.capacity.snapshot.get و worker.capacity.report

- **هدف:** دریافت مشاهده ظرفیت مستقل برای Worker.
- **Readback:** capacity revision، sequence، اندازه‌گیری operational، واحد و accounting mode مرتبط.
- **Evidence موفق:** snapshot تازه و قابل انتساب به Worker، بدون sequence gap و با معنای روشن ظرفیت.
- **محدودیت:** ظرفیت self-reported به‌تنهایی اثبات نمی‌شود؛ مقدار NULL/unknown یا stale، تخصیص جدید را مسدود می‌کند. Provider حق افزایش cap مرکزی را ندارد.

### ۷.۵ assignment.provision

- **هدف:** ایجاد یا آماده‌سازی منبع فقط برای Assignment مستعار مشخص.
- **Readback الزامی:** lookup بر اساس commandId و Assignment ID، resource identity، Worker target، generation، وضعیت provision و digest پیکربندی غیرمحرمانه.
- **Evidence موفق:** منبع دقیقاً یک‌بار به Assignment/Worker مورد انتظار متصل باشد؛ generation و digest با intent یکسان باشد؛ منبع فعال/قابل‌استفاده طبق health gate باشد.
- **عدم اثر:** absent_authoritative فقط وقتی معتبر است که lookup پوشش کامل، consistency و semantics حذف/ایجاد را تضمین کند.
- **حالت مبهم:** وجود credential/Secret بدون امکان مقایسه مقدار، present_unverifiable است نه success.
- **ممنوع:** ایجاد منبع دوم با commandId جدید به‌دلیل timeout؛ تغییر Assignment یا subscription مرکزی از Provider.

### ۷.۶ assignment.read

- **هدف:** مشاهده وضعیت منبع Assignment.
- **Readback:** assignment pseudonymous ID، Worker، generation، resource state، revision و آخرین lifecycle command مرجع.
- **Evidence موفق:** نتیجه از Provider authoritative source آمده و به Assignment/Worker درست متصل است.
- **محدودیت:** این readback به‌تنهایی مصرف واقعی، تحویل end-to-end داده یا terminal شدن اتصال را ثابت نمی‌کند.

### ۷.۷ assignment.drain

- **هدف:** جلوگیری از تخصیص/پذیرش جدید روی Worker یا scope مشخص.
- **Readback:** Worker drain state، drain generation، commandId آخرین تغییر و وضعیت پذیرش جدید.
- **Evidence موفق:** Worker در generation مورد انتظار واقعاً admission/provision جدید را رد کند.
- **محدودیت:** drain به‌تنهایی اثبات قطع اتصال موجود نیست؛ Grant و Coordinator فقط با evidence مستقل lifecycle می‌گیرند.

### ۷.۸ assignment.revoke

- **هدف:** revoke credential یا منبع همان Assignment.
- **Readback:** credential/resource state، generation، revoke commandId و در صورت امکان اثبات رد درخواست جدید با credential قبلی.
- **Evidence موفق:** منبع/credential دقیق هدف در Provider authoritative store revoked باشد و مسیر استفاده مجدد بسته باشد.
- **محدودیت:** revoke موفق، پایان اتصال قبلی یا settlement Grant را اثبات نمی‌کند. D7 و G6 پابرجاست.
- **حالت مبهم:** اگر Secret write-only باشد و فقط presence قابل مشاهده باشد، نتیجه present_unverifiable می‌ماند مگر یک challenge یا evidence مستقل و امن برابری/ابطال را ثابت کند.

### ۷.۹ assignment.lifecycle.report

- **هدف:** دریافت event گزارش‌شده از Provider.
- **Readback:** event ID، sequence، Assignment generation، source identity و status.
- **Evidence موفق:** event تکراری dedupe شود؛ event خارج از ترتیب ذخیره و reconcile شود؛ event قدیمی نتواند وضعیت جدید را عقب ببرد.
- **محدودیت:** گزارش Provider evidence ورودی است، نه terminal evidence خودکار برای Grant یا Coordinator.

### ۷.۱۰ assignment.usage.report

- **هدف:** گزارش مصرف pseudonymous و ترتیبی.
- **Readback:** report ID، Assignment ID، sequence، range/counter semantics، source identity و digest payload.
- **Evidence موفق:** reportId با payload یکسان idempotent؛ reportId با payload متفاوت conflict؛ sequence gap یا counter rollback به reconciliation برود.
- **محدودیت:** دریافت report به‌تنهایی settlement نهایی Grant نیست. اعتبار byte source، semantics شمارنده و استقلال آن از counter رزروشده باید جداگانه ثابت شود.

## ۸. Recovery matrix برای پنجره‌های Crash

| پنجره | وضعیت Journal | اقدام مجاز |
|---|---|---|
| قبل از Provider claim | فقط Control Plane intent موجود است | dispatch همان commandId تا قبل از expiry و با fencing معتبر |
| پس از claim و قبل از ثبت effect_pending | معلوم نیست اجراکننده از claim عبور کرده یا نه | خواندن Journal و adapter؛ عدم اجرای موازی |
| پس از effect_pending و قبل از effect | از روی state به‌تنهایی عدم اثر ثابت نیست | readback؛ فقط absent_authoritative اجازه ادامه همان command را می‌دهد |
| پس از effect و قبل از receipt | اثر ممکن است انجام شده باشد | readback منبع؛ عدم ایجاد command جدید |
| پس از receipt و قبل از readback | Provider اثر را ادعا کرده، ولی هنوز تأیید نشده | readback operation-specific |
| پس از readback موفق و قبل از ثبت succeeded | evidence ممکن است موجود یا قابل بازیابی باشد | بازیابی evidence و تطبیق generation؛ سپس ثبت transition |
| پس از succeeded و قبل از پاسخ HTTP | نتیجه نهایی durable است | همان commandId نتیجه قبلی را بازمی‌گرداند |
| پس از پاسخ Provider و قبل از D1 commit | Provider Journal مرجع effect محلی است؛ D1 intent مرجع orchestration | Control Plane با همان commandId وضعیت را بخواند و D1 را reconcile کند |
| هنگام دو recovery worker هم‌زمان | رقابت claim | CAS/fencing محلی؛ فقط یک recovery owner مؤثر |
| Registry یا key service unavailable | هویت/مجوز جاری قابل اثبات نیست | mutation متوقف؛ read-only محدود فقط اگر policy صریحاً اجازه دهد |

**نکته:** absent_authoritative فقط وقتی مجوز ادامه همان command است که adapter و منبع هدف تضمین کنند lookup کامل است و عملیات هنوز منقضی/منسوخ نشده است. در غیر این صورت، absence مشاهده‌شده ممکن است ناشی از eventual consistency یا scope ناقص باشد و باید uncertain بماند.

## ۹. پاسخ RPC و قرارداد نتیجه

پاسخ امضاشده باید حداقل شامل این فیلدهای معنایی باشد:

- contractVersion و response type
- Provider ID، Worker audience و Source Instance ID
- commandId، operation و payloadHash مرجع
- command state و stateRevision
- target و fencing tuple مشاهده‌شده
- result classification
- readback classification و evidence reference، اگر اجرا شده
- observedAt و freshness/sequence metadata
- error class محدود و غیرحساس

پاسخ باید با کلید فعال Source/Provider و قرارداد امضای نسخه‌بندی‌شده امضا شود. Control Plane باید امضای پاسخ، audience، هویت، commandId/hash، target و fencing را بررسی کند. پاسخ معتبر رمزنگاری‌شده ولی stale یا خارج از scope، قابل پذیرش نیست.

## ۱۰. Retention، پاک‌سازی و حفاظت داده

عدد retention یا expiry جدیدی در این سند تعیین نمی‌شود.

- retention Journal باید پس از اندازه‌گیری بیشینه retry، command expiry، بازه reconciliation، نیاز audit و محدودیت storage تصویب شود.
- command record تا زمانی که retry/reconciliation یا بررسی audit معتبر ممکن است، نباید حذف شود.
- terminal بودن به‌تنهایی مجوز حذف فوری نیست.
- پاک‌سازی فقط با policy نسخه‌بندی‌شده، retention proof و tombstone/dedupe protection مجاز است.
- حذف nonce از Replay Store با retention command Journal یکی نیست.
- logها باید commandId و شناسه‌های مستعار لازم را داشته باشند؛ Secret، private key، credential خام، customer UUID و payload اتصال ممنوع است.
- برای جلوگیری از افشای رفتار مشتری، Provider Journal نباید هویت مشتری یا اطلاعات مالی دریافت کند.

## ۱۱. Fault-injection و معیار پذیرش

پیش از Runtime، موارد زیر باید به تست مستقل تبدیل شوند:

1. دو درخواست هم‌زمان با commandId و hash یکسان؛ فقط یک effect.
2. commandId یکسان با hash متفاوت؛ conflict و صفر effect دوم.
3. commandId یکسان با target یا fencing متفاوت؛ conflict.
4. crash پس از claim و پیش از effect؛ recovery بدون اجرای موازی.
5. crash پس از effect و پیش از receipt؛ readback موفق بدون effect تکراری.
6. response drop پس از succeeded؛ retry همان نتیجه نهایی را دریافت کند.
7. command expired؛ effect جدید رد شود، readback با nonce تازه مجاز بماند.
8. stale recovery worker؛ fencing مانع نوشتن state قدیمی شود.
9. present_unverifiable برای Secret write-only؛ هرگز succeeded نشود.
10. absent_authoritative با consistency ناکافی؛ اجازه effect retry ندهد.
11. readback ناقص/غیردسترس؛ command uncertain بماند.
12. Provider/Worker/Assignment epoch قدیمی؛ mutation رد شود.
13. revoke موفق بدون terminal connection evidence؛ Grant و Coordinator آزاد نشوند.
14. reportId تکراری با payload یکسان؛ dedupe؛ با payload متفاوت conflict.
15. report sequence gap، rollback یا out-of-order؛ reconciliation و عدم پذیرش خام.
16. دو recovery worker؛ فقط یک claim معتبر و هیچ transition عقب‌گردی رخ ندهد.
17. journal retention در مرز retry/reconciliation؛ idempotency از بین نرود.
18. Provider پاسخ امضاشده با audience یا commandId اشتباه؛ رد شود.

معیار پذیرش مشترک: پس از restart، state هر Authority جداگانه خوانده شود؛ هیچ اثر تکراری، release بی‌مدرک، success حدسی یا عقب‌گرد fencing رخ ندهد.

## ۱۲. گیت‌های باز

- [x] نیاز به Journal مستقل Provider از Replay Store و Provisioning Journal تثبیت شد.
- [x] فیلدهای immutable، تاریخچه transition و stateهای مفهومی تعریف شدند.
- [x] duplicate/conflict و claim هم‌زمان تعریف شدند.
- [x] طبقه‌بندی readback و recovery windowها تعریف شدند.
- [x] ماتریس readback برای عملیات MVP نوشته شد.
- [ ] منبع storage/atomic primitive سازگار با محیط واقعی Provider انتخاب و با تست اثبات شود.
- [ ] idempotency و consistency هر adapter/resource به‌صورت operation-specific اثبات شود.
- [ ] semantics دقیق absent_authoritative برای هر منبع مستند شود.
- [ ] مدل D1 Control Plane Journal و هماهنگی آن با Provider Journal جداگانه طراحی شود.
- [ ] retention و clock policy با اندازه‌گیری واقعی تعیین و نسخه‌بندی شود.
- [ ] JSON Schema، canonical fixtures و test vectors پس از بستن موارد بالا تدوین شوند.
- [ ] fault-injection در Runtime هدف اجرا شود.

## ۱۳. مرز ایمنی

- این تغییر فقط سند طراحی است.
- هیچ Runtime، تست، schema اجرایی، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا Cloudflare resource تغییر نکرده است.
- هیچ حساب Provider یا Production ساخته/فعال نشده است.
- هیچ Deploy، merge یا Production activation انجام نشده است.
- هیچ مقدار عددی تازه برای retention، TTL، retry یا clock skew تصویب نشده است.
