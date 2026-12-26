# VIRAN — نقشه اجرایی مرحله‌ای Admission Gate (پس از تأیید G1 تا G7)

**وضعیت:** پیش‌نویس برنامه اجرایی؛ نیازمند بازبینی و تأیید جداگانه پیش از هر پیاده‌سازی  
**مبنای تصمیم:** PRهای 100 تا 106، همگی ثبت‌کننده تصمیم‌های معماری G1 تا G7  
**محدوده این سند:** برنامه‌ریزی، ترتیب وابستگی‌ها، معیارهای پذیرش و نقاط توقف؛ بدون تغییر runtime یا زیرساخت

## 1. هدف و مرز مجوز

هفت تصمیم معماری G1 تا G7 تأیید شده‌اند. این امر فقط معماری هدف را مشخص می‌کند و به‌تنهایی مجوز اجرای کد، DDL/SQL، migration، ساخت یا تغییر Durable Object، binding/export، secret، route، webhook، scheduler، منبع Cloudflare، deployment، فعال‌سازی production یا merge صادر نمی‌کند.

این نقشه برای تبدیل تصمیم‌ها به کارهای کوچک، قابل‌آزمون و قابل‌بازبینی است. هر مرحله باید PR مستقل، تست‌های متناسب و تأیید صریح لازم را داشته باشد. همه PRها Draft/open/unmerged باقی می‌مانند مگر مالک پروژه جداگانه خلاف آن را تأیید کند.

## 2. تصمیم‌های تثبیت‌شده

- **G1:** یک Admission Gate Durable Object مستقل برای هر Subscription؛ مرجع سریال‌سازی پذیرش اتصال جدید و lifecycle مؤثر بر مجوز پذیرش.
- **G2:** revision افزایشی و monotonic با نام `subscriptionAdmissionRevision` فقط برای تغییرات مؤثر بر مجوز پذیرش؛ نه برای مصرف عادی quota یا telemetry.
- **G3:** ترتیب پذیرش: احراز هویت و خواندن D1 → ذخیره/بازیابی snapshot تغییرناپذیر سیاست Grant → آماده‌سازی/تطبیق Quota Ledger بدون Session/Grant اتصال → آماده‌سازی TCP/bridge بدون payload → Gate ticket → Coordinator reservation و Session/Grant → readback معتبر → تکمیل ticket → شروع Relay و ارسال payload.
- **G4:** lifecycle مؤثر بر پذیرش ابتدا Gate را می‌بندد، ticketهای قبلی را تعیین‌تکلیف می‌کند، سپس D1 را با CAS دقیق تغییر می‌دهد و readback می‌گیرد. ابهام مانع عبور است؛ timeout مجوز بازگشایی یا آزادسازی نیست.
- **G5:** خرابی نهایی Worker با Lifecycle Intent پایدار و fan-out مستقل برای هر Subscription؛ Gate هرکدام بسته و ticketها تعیین‌تکلیف شوند؛ فقط سپس Assignment همان Subscription terminal شود.
- **G6:** بستن Gate فقط پذیرش اتصال جدید را متوقف می‌کند. اتصال‌های موجود lifecycle جدا دارند. تسویه Grant، آزادسازی quota reservation و Coordinator slot هرکدام شواهد terminal مستقل می‌خواهند.
- **G7:** ارتباط داخلی احراز هویت‌شده و مجاز به‌ازای caller/operation/target؛ command ID پایدار، idempotency با payload دقیق، replay protection، schema validation، fencing، audit امن و fail-closed. مسیر عمومی/مشتری/تلگرام دسترسی مستقیم ندارد.

تصمیم‌های قبلی نیز برقرارند: **Model A** یعنی یک Grant برای هر اتصال و بدون renewal در همان اتصال؛ **Allow partial** یعنی هر Grant مثبت، حتی اگر کمتر از مقدار درخواستی باشد، می‌تواند Relay را آغاز کند.

## 3. مواردی که هنوز تصمیم/شواهد فنی لازم دارند

تصویب G1 تا G7 به‌معنای حل همه جزئیات اجرایی نیست. موارد زیر باید پیش از مرحله وابسته بسته شوند:

1. **سیاست عددی Grant:** requestedBytes، حداقل/حداکثر درخواست، TTL، حاشیه امن نسبت به Coordinator lease و Subscription expiry، deadlineهای داخلی. هیچ مقدار عددی از قبل تصویب نشده است.
2. **سیاست زمان:** یک مرجع trusted برای capture زمان؛ ذخیره زمان در snapshot و استفاده مجدد در retry؛ بررسی skew و deadlineها.
3. **snapshot و catalogue پایدار:** D1 policy catalogue، active pointer، immutable per-attempt snapshot، canonical serialization/hash، CAS و recovery. طرح منطقی مستند شده اما DDL و پیاده‌سازی وجود ندارد.
4. **revision واقعی D1:** افزودن و افزایش اتمیک `subscriptionAdmissionRevision` در تمام writerها و triggerهای مجاز؛ inventory فعلی مسیرهای بررسی‌شده حداقل مجموعه است و نباید ادعای جامعیت بدون بررسی مجدد شود.
5. **قواعد Assignment:** generation و CAS دقیق در failover، suspension، Worker terminal health و reactivation.
6. **سیاست اتصال موجود:** برای هر علت G6 (suspend، cancel/revoke، Worker failure، failover) باید مشخص شود اتصال جاری ادامه می‌دهد، درخواست خاتمه می‌گیرد یا با مسیر مستقل revoke می‌شود؛ درخواست close به‌تنهایی اثبات خاتمه نیست.
7. **بازیابی عدم قطعیت:** منبع معتبر byte accounting در شرایط ارسال مبهم، اثبات terminal، سیاست نگهداری/escalation/writeoff برای reservation حل‌نشده و آزادسازی Coordinator. هیچ timeout-based settlement/release مجاز نیست.
8. **امنیت داخلی:** مکانیزم واقعی service identity، credential rotation، authorization matrix، حفاظت replay/fencing و حدود اعتماد RPC باید با ابزارهای موجود سازگار و قابل‌آزمون شود.
9. **Worker health fan-out:** مدل پایدار intent، snapshot فهرست Subscriptionهای متأثر، پیشرفت جزئی، retry، و سیاست بازگشت Worker به healthy/reopen.
10. **مرزهای provisioning:** تضمین شود آماده‌سازی پیش از Gate هیچ Session/Grant یا ظرفیت اتصال رزرو نمی‌کند و payload عبور نمی‌دهد.

## 4. مراحل پیشنهادی و وابستگی‌ها

### مرحله 0 — Baseline و تکمیل inventory
- تثبیت commit مبنا و ثبت دقیق source files، migrationها، triggerها، schedulerها و تمام مسیرهای نوشتن Subscription/Assignment/Credential/Worker health.
- تفکیک writer مستقیم، trigger غیرمستقیم، scheduler، Telegram/admin handler و projection.
- برای هر writer مشخص شود: revision bump، Gate barrier، D1 CAS، readback، idempotency، unknown-outcome recovery.
- مسیرهای جدید/خارج از inventory قبلی باید با جست‌وجو و شواهد فایل/خط تأیید شوند؛ نبودن موردی را بدون بررسی ادعا نکنیم.

**خروجی:** ماتریس writer نهایی و فهرست bypassها.  
**معیار عبور:** هیچ مسیر authorization-relevant ناشناخته یا بدون مالک مشخص باقی نماند.

### مرحله 1 — قراردادهای خالص و تست‌پذیر
- تعریف مدل خالص Gate، ticket state machine، command envelope و transition rules.
- تعریف canonical snapshot schema/hash و versioning؛ تمایز null از absent و رد فیلد ناشناخته.
- تعریف قراردادهای CAS، command receipt، deterministic command ID و fencing.
- تعریف مدل lifecycle intent و fan-out state برای Worker.
- تست‌های pure model برای race، replay، stale revision، stale Assignment generation، changed payload و unknown state.

**خروجی:** قراردادها و تست‌های مستقل از D1/DO.  
**معیار عبور:** تمام transitionها و invariantها در تست مدل پوشش داده شوند؛ هیچ رفتار timeout-based برای عبور از uncertainty وجود نداشته باشد.

### مرحله 2 — سیاست Grant و snapshot پایدار
- ابتدا اعداد و سیاست Grant، زمان، deadlineها و retention/escalation لازم به‌صورت جداگانه تعیین و تأیید شوند.
- پیاده‌سازی catalogue نسخه‌دار و active pointer با CAS و immutable published versions.
- پیاده‌سازی snapshot تغییرناپذیر برای هر request/attempt، با canonical hash و state transitions دارای CAS.
- ذخیره snapshot قبل از هر اثر جانبی Coordinator یا connection-specific Ledger.
- retry فقط همان snapshot و timestamp و command IDs را بازیابی کند؛ هیچ policy re-resolution پس از restart انجام نشود.

**خروجی:** ذخیره‌سازی قابل‌بازیابی policy/snapshot و تست SQLite/D1.  
**معیار عبور:** race فعال‌سازی policy، crash قبل/بعد از insert، unknown D1 result، duplicate request و concurrent recovery به‌طور قطعی تست شوند.

### مرحله 3 — Admission Gate Durable Object
- ساخت Gate مستقل برای هر Subscription، شامل bootstrap/projection، admission epoch/revision، حالت open/closing/closed، ticketها و command receipts.
- عملیات اتمیک begin/complete/abort و lifecycle close/barrier با idempotency و fencing.
- Gate فقط با revision و Assignment projection معتبر کار کند؛ missing/stale/mismatch باید fail-closed باشد.
- bootstrap/recovery باید از D1 authoritative state انجام شود؛ projection نامعلوم نباید خودکار open شود.

**خروجی:** Gate model، DO، storage migration و تست runtime محلی.  
**معیار عبور:** دو isolate هم‌زمان فقط یک ticket منطقی ایجاد کنند؛ lost response و retry همان نتیجه را بدهد؛ stale caller نتواند revision جدید را overwrite کند.

### مرحله 4 — lifecycle orchestration و writer migration
- تبدیل suspend/cancel/reactivate/failover و سایر writerهای شناسایی‌شده به Gate-first protocol مطابق G4.
- افزودن CAS دقیق روی Subscription revision/status و Assignment ID/generation/status؛ zero-row هرگز موفقیت تلقی نشود.
- تغییر Worker terminal-health trigger از terminalize مستقیم Assignment به ثبت durable intent/outbox؛ fan-out طبق G5 برای هر Subscription.
- پوشش quota exhaustion و credential/endpoint authorization changes به‌عنوان lifecycle writerها.
- حفظ quota accounting مستقل از Gate؛ projection یا D1 lease state جایگزین Grant settlement/Coordinator close نیست.

**خروجی:** orchestratorها، migrationهای لازم و تست race/fault injection.  
**معیار عبور:** تمام writerهای authorization-relevant از barrier عبور کنند؛ partial fan-out قابل بازیابی باشد؛ D1 failure پس از Gate close باعث reopen ناامن نشود.

### مرحله 5 — اتصال Admission به Gate
- ادغام Gate در مسیر فعلی Relay طبق ترتیب G3.
- آماده‌سازی TCP/bridge پیش از ticket فقط بدون payload و با cleanup قطعی در صورت رد Gate.
- Coordinator reservation و connection-specific Quota Session/Grant فقط پس از ticket.
- تکمیل Gate ticket فقط پس از readback معتبر Coordinator و Grant مثبت با identity یکسان.
- Relay و payload فقط پس از ticket completed و توافق تمام اجزا شروع شوند.

**خروجی:** runtime composition و تست‌های Worker/DO.  
**معیار عبور:** هیچ مسیر bypass، payload زودهنگام، duplicate Grant یا reservation بدون ticket وجود نداشته باشد.

### مرحله 6 — امنیت داخلی G7
- تعیین و پیاده‌سازی هویت سرویس فراخواننده و authorization به‌ازای operation/target.
- محدودسازی internal RPC؛ عدم expose مستقیم از public route، customer API یا Telegram.
- اعتبارسنجی schema/version و payload کامل؛ command ID با payload hash ثابت؛ replay protection و fencing.
- audit امن برای caller/operation/target/outcome/correlation؛ redaction در logs، errors، traces و audit.
- تست cross-Subscription/Worker isolation، caller جعلی، stale command، changed payload و تلاش برای force-release.

**خروجی:** security boundary و تست منفی برای تمام command familyها.  
**معیار عبور:** همه commandها در ماتریس مجوز پوشش داده شوند؛ هیچ credential/UUID یا secret در خروجی‌های قابل مشاهده ظاهر نشود.

### مرحله 7 — lifecycle اتصال موجود و reconciliation
- سیاست cause-specific اتصال‌های موجود را برای هر حالت G6 جداگانه تصویب و پیاده‌سازی کن.
- اثبات مستقل terminal برای Grant settlement و Coordinator slot release؛ این دو transition مستقل بمانند.
- منبع authoritative برای byte accounting در delivery ambiguity و reconciliation طراحی شود.
- سیاست reservationهای unresolved، retention، escalation و هرگونه writeoff باید جداگانه تصویب شود.
- هیچ timeout یا local close request جای terminal evidence را نگیرد.

**خروجی:** terminal/reconciliation protocol و تست‌های fault-injection.  
**معیار عبور:** هیچ رزرو یا slot نامطمئن به‌صورت حدسی آزاد نشود؛ settled Grant بدون Coordinator close و برعکس، قابل بازیابی و قابل ممیزی باشد.

### مرحله 8 — آزمون یکپارچه و آمادگی انتشار
- اجرای ماتریس raceهای R01–R14 و افزودن موارد جدید از inventory.
- تفکیک شواهد pure model، SQLite integration، Miniflare/DO runtime و live Cloudflare.
- live Cloudflare test فقط با مجوز جداگانه، منابع VIRAN مجزا و محافظت از منابع سایر پروژه‌ها.
- بررسی امنیت، observability، recovery runbook، rollback/recovery و هزینه/محدودیت‌های پلن رایگان.
- deployment و production activation نیازمند تأیید مستقل است و از این roadmap نتیجه نمی‌شود.

**خروجی:** readiness report با شواهد، محدودیت‌ها و فهرست موارد باز.  
**معیار عبور:** تمام checks مربوط به commit دقیق سبز؛ هیچ check لغو/ناقص؛ تمام ریسک‌های بحرانی تعیین تکلیف شده باشند.

## 5. ترتیب وابستگی خلاصه

`Baseline/Inventory → Pure Contracts → Policy+Snapshot → Gate DO → Lifecycle Writers → Relay Admission Integration → G7 Security Hardening → Existing-Connection/Terminal Reconciliation → Full Readiness`

امنیت G7 باید از ابتدای طراحی در قراردادها لحاظ شود؛ مرحله 6 سخت‌سازی و تکمیل enforcement است، نه مجوز اجرای commandهای ناامن در مراحل قبل. تست‌های امنیتی و fail-closed در تمام مراحل الزامی‌اند.

## 6. قواعد کنترل پروژه

- یک PR کاری در هر مرحله؛ PRهای قبلی Draft/open/unmerged می‌مانند.
- هر تغییر فقط روی repo عمومی `mfeyziaz-web/viran-ci` و شاخه توسعه انجام شود؛ منبع خصوصی backup بدون ضرورت تغییر نکند.
- CI فقط روی SHA دقیق head همان PR ارزیابی شود؛ هر سه job الزامی باید completed/success باشند.
- لغو، شکست یا job در حال اجرا موفقیت محسوب نمی‌شود؛ تا رفع علت و اجرای مجدد همان مرحله جلو نرو.
- هیچ deploy، Cloudflare resource، secret، binding، route، webhook، scheduler یا migration عملیاتی بدون تأیید صریح جداگانه انجام نشود.
- منابع موجود Cloudflare متعلق به پروژه‌های دیگر دست‌نخورده بمانند.
- این سند خودبه‌خود هیچ‌یک از مراحل اجرایی را مجاز نمی‌کند؛ شروع مرحله 0/1 نیز باید با محدوده روشن و تأیید مناسب انجام شود.

## 7. وضعیت فعلی

- G1 تا G7: تأییدشده و ثبت‌شده در PR100–PR106.
- PR106: CI موفق روی SHA دقیق؛ باز، Draft، ادغام‌نشده.
- Admission Gate runtime، D1 schema/migrations و lifecycle integration: هنوز پیاده‌سازی نشده‌اند.
- تصمیم‌های عددی Grant و سیاست cause-specific اتصال‌های موجود: باز.
- هیچ منبع جدید Cloudflare یا محیط production در این مرحله ساخته یا تغییر داده نشده است.
