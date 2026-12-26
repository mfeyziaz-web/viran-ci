# ماتریس مجوز عملیات و مرزهای Command Journal در Provider RPC

**وضعیت:** تکمیل طراحی PR110؛ Draft برای بازبینی.  
**مبنا:** D1–D10، G1–G7 و سند نگاشت هویت/audience/fencing در همین PR.  
**محدودیت:** فقط سند معماری؛ هیچ Runtime، تست، Schema اجرایی، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا منبع Cloudflare تغییر نمی‌کند.

## ۱. اصول authorization

1. مجوز از هویت رمزنگاری‌شده caller + Registry + operation + target + lifecycle + fencing به‌دست می‌آید؛ نه از فیلدهای ادعایی body.
2. Control Plane تنها مرجع مجاز صدور command است. Provider فقط scope منابع خودش را اجرا می‌کند.
3. هر عملیات دقیقاً یک scope اصلی دارد: Provider، Worker یا Assignment. scopeهای وابسته باید صریحاً در command envelope بیایند.
4. مجوز read به‌معنای مجوز mutation نیست؛ مجوز یک Worker به Worker دیگر سرایت نمی‌کند.
5. Provider یا Worker معلق می‌تواند در برخی عملیات پاک‌سازی/revoke هدف قرار گیرد؛ تعلیق نباید راه recovery را ببندد.
6. هیچ operation Provider RPC اجازه نوشتن مستقیم در Subscription، Wallet، Grant، Quota Ledger، Admission Gate یا Worker Coordinator را ندارد.
7. پاسخ موفق Provider فقط نتیجه اجرای محلی را گزارش می‌کند؛ پذیرش نهایی، eligibility، settlement و آزادسازی منابع مرکزی در Control Plane و با شواهد مستقل انجام می‌شود.

## ۲. ماتریس مجوز Operation

| Operation | جهت | Scope اصلی | شرط هویت/هدف | Lifecycle مجاز | اثر و محدودیت |
|---|---|---|---|---|---|
| provider.describe | Control → Provider | Provider | Control Plane معتبر؛ Provider ID مطابق مقصد | onboarding/verified/active/suspended برای read-only | فقط معرفی نسخه/قابلیت؛ بدون mutation |
| worker.capabilities.get | Control → Provider | Worker | audience دقیق Worker و عضویت در Provider | onboarding/verified/active؛ suspended فقط برای audit محدود | read-only؛ قابلیت گزارش‌شده به‌تنهایی eligibility نیست |
| worker.health.challenge | Control → Provider | Worker | audience دقیق Worker | onboarding/verified/active/suspended | probe غیرمخرب؛ پاسخ stale/نامعتبر healthy محسوب نمی‌شود |
| worker.capacity.snapshot.get | Control → Provider | Worker | audience دقیق Worker | onboarding/verified/active/suspended | snapshot read-only؛ ظرفیت نامعلوم/قدیمی همچنان unknown است |
| assignment.read | Control → Provider | Assignment | Assignment مستعار در Registry به همان Provider/Worker متصل باشد | همه وضعیت‌ها، در صورت امکان read-only | readback؛ نه اثبات تحویل داده یا terminal evidence به‌تنهایی |
| assignment.provision | Control → Provider | Assignment + Worker | Assignment دقیق و نسل جاری؛ Worker مقصد allowlisted | Provider verified/active و Worker active و onboarding کامل | آماده‌سازی فقط همان Assignment؛ بدون ایجاد Subscription/Grant/رزرو مرکزی |
| assignment.revoke | Control → Provider | Assignment + Worker | Assignment تاریخی متعلق به همان Worker؛ نسل و command معتبر | active/draining/suspended/revoked cleanup؛ در compromise فقط با مسیر اضطراری و اعتبار کلید CP | revoke فقط همان credential/Assignment؛ به‌تنهایی Coordinator slot یا Grant را آزاد نمی‌کند |
| assignment.drain | Control → Provider | Worker | audience دقیق Worker | active/draining؛ امکان تکرار idempotent | توقف پذیرش تخصیص جدید؛ رفتار اتصال موجود مستقل و تابع G6/D7 |
| worker.health.report | Provider → Control | Worker + Source | امضای Source فعال و نگاشت Worker/Provider معتبر | onboarding/verified/active؛ گزارش نهایی پس از revoke فقط در reconciliation مجاز | ورودی evidence؛ Control Plane health را محاسبه می‌کند |
| worker.capacity.report | Provider → Control | Worker + Source | Source معتبر، sequence و timestamp قابل بررسی | verified/active؛ در suspended فقط گزارش reconciliation محدود | ورودی observation؛ ظرفیت مستقیماً آزاد یا رزرو نمی‌شود |
| assignment.lifecycle.report | Provider → Control | Assignment + Worker + Source | Assignment مستعار به همان Worker/Provider متصل باشد | همه وضعیت‌ها با محدودیت event نوع terminal | فقط ادعای وضعیت؛ readback/تطبیق لازم است |
| assignment.usage.report | Provider → Control | Assignment + Source | assignment pseudonymous و source/key pin معتبر | فقط جریان مجاز گزارش‌دهی | ورودی مصرف؛ هیچ settlement خودکار Grant یا آزادسازی reservation انجام نمی‌دهد |

### ۲.۱ عملیات ممنوع

در RPC Provider نسخه MVP هیچ operation برای موارد زیر وجود ندارد:

- ایجاد/تغییر/لغو Subscription یا Order؛
- تغییر Wallet، Ledger، قیمت یا پرداخت؛
- صدور/settle کردن Grant یا تغییر Quota Lease؛
- باز/بسته کردن Admission Gate یا آزادسازی Coordinator slot؛
- انتخاب Worker، تغییر Assignment به Provider دیگر یا افزایش ظرفیت مجاز؛
- دسترسی به اطلاعات هویتی مشتری، Telegram ID، ایمیل، کیف پول یا مبلغ؛
- اجرای فرمان روی Worker خارج از Provider/allowlist خود.

هر درخواست ناشناخته یا operation خارج از allowlist باید قبل از effect رد شود.

## ۳. قواعد ویژه برای تعلیق و رخداد امنیتی

### ۳.۱ تعلیق عملیاتی عادی

- Provider suspended: provision جدید و فعال‌سازی Assignment جدید ممنوع؛ readback، health/capacity محدود و cleanup/revoke برای منابع متعلق به همان Provider مجاز می‌ماند.
- Worker draining/suspended: provision جدید روی همان Worker ممنوع؛ drain/revoke/readback برای Assignmentهای موجود مجاز می‌ماند.
- Assignment revoked/ended: provision مجدد با همان نسل ممنوع؛ readback و reconciliation گزارش دیررس طبق policy مجاز است.
- تعلیق عادی به‌تنهایی دستور قطع اتصال موجود نیست؛ قواعد D7/G6 پابرجاست.

### ۳.۲ رخداد امنیتی

- compromise کلید/Account Provider: افزایش durable `providerSecurityEpoch` و توقف admission جدید برای تمام Workerهای همان Provider.
- compromise یک Worker: افزایش `workerLifecycleGeneration` همان Worker و fencing همان Worker؛ سایر Workerهای Provider فقط در صورت شواهد compromise در مرز Account متأثر می‌شوند.
- revoke فوری کلید باید در Registry ثبت شود؛ کلید revoked حتی با signature ریاضی معتبر پذیرفته نمی‌شود.
- اگر هویت/کلید Control Plane در معرض خطر باشد، تمام عملیات mutation متوقف می‌شود تا هویت جایگزین و trust registry به‌صورت کنترل‌شده برقرار شود.
- timeout یا نبود پاسخ revoke هیچ‌گاه به اثبات termination یا آزادسازی ظرفیت مرکزی تبدیل نمی‌شود.

## ۴. Command Journal: یکتایی intent و کنترل اثر

Command Journal با Request Replay Store دو منبع داده/وظیفه جدا دارد:

- Request Replay Store: یکتایی nonce هر درخواست HTTP در scope هویت، audience و keyId.
- Command Journal: یکتایی intent عملیاتی با commandId و payloadHash؛ retry با nonce جدید می‌تواند همان command را ادامه دهد، اما اثر دوم نمی‌سازد.

### ۴.۱ کلید یکتایی و payload binding

هر command باید این مشخصات را به‌صورت immutable ثبت کند:

- commandId و payloadHash بایت‌های خام body؛
- contractVersion، operation و messageType؛
- Control Plane service identity و keyId صادرکننده؛
- providerId، workerId و assignmentId در صورت نیاز؛
- providerSecurityEpoch، workerLifecycleGeneration و assignmentGeneration متناسب با scope؛
- issuedAt، expiresAt، correlationId و target؛
- وضعیت فعلی، تاریخچه transition، نتیجه عمومی و readback evidence reference.

قواعد:

1. commandId جدید پیش از ثبت پایدار intent ساخته نمی‌شود؛ intent ابتدا journal می‌شود و بعد dispatch.
2. همان commandId + همان hash + همان target/fencing فقط وضعیت/نتیجه قبلی را بازمی‌گرداند.
3. همان commandId با hash، operation، target یا fencing متفاوت conflict قطعی است؛ هیچ اثر جدیدی اجرا نمی‌شود.
4. intent جدید فقط با commandId جدید و دلیل/ارتباط مستقل ایجاد می‌شود؛ commandId جدید برای دور زدن uncertain ممنوع است.
5. command expired برای effect جدید پذیرفته نمی‌شود؛ readback با درخواست تازه و nonce جدید مجاز است.
6. command journal باید durable و در برابر دو درخواست هم‌زمان با claim اتمیک/CAS مقاوم باشد.

### ۴.۲ ماشین حالت پیشنهادی

| از | به | شرط |
|---|---|---|
| created | dispatched | intent پایدار، target و policy snapshot ثبت شده |
| dispatched | accepted | Provider امضا، مجوز، replay، commandId و fencing را پذیرفته |
| dispatched | rejected | رد قطعی پیش از effect |
| accepted | running | Provider claim اجرای effect را durable کرده |
| accepted/running | uncertain | timeout، قطع ارتباط، crash یا شواهد متناقض |
| running | succeeded | effect و readback معتبر با همان commandId/hash/fencing |
| running | failed_terminal | شکست قطعی و عدم effect/وضعیت نهایی قابل اثبات |
| uncertain | reconciling | شروع readback/recovery با commandId اصلی |
| reconciling | succeeded | اثر نهایی اثبات شد |
| reconciling | failed_terminal | عدم اثر/شکست قطعی اثبات شد |
| reconciling | uncertain | شواهد کافی نیست یا دسترسی/readback ناممکن است |

ممنوع:
- accepted به‌معنای succeeded نیست.
- timeout به‌معنای failed_terminal نیست.
- uncertain با گذشت زمان خودکار به terminal تبدیل نمی‌شود.
- پاسخ دیررس با fencing قدیمی نمی‌تواند وضعیت جدیدتر را عقب ببرد.
- transition نهایی باید append-only/auditable باشد؛ بازنویسی بی‌ردپای تاریخچه ممنوع است.

## ۵. ترتیب کنترل رقابت و effect

ترتیب مفهومی اجرای command mutation:

1. Verify transport signature و audience دقیق.
2. Resolve caller/Provider/Worker/Source از Registry.
3. بررسی operation allowlist و lifecycle.
4. اتمیک claim کردن commandId + payloadHash؛ conflict یا duplicate طبق نتیجه قبلی.
5. بررسی expiry و tuple fencing در برابر نسل جاری authoritative.
6. durable ثبت claim نسل/transition در scope صحیح.
7. اجرای effect idempotent در Provider.
8. ثبت outcome؛ در صورت ابهام uncertain.
9. readback با commandId و target اصلی.
10. ثبت evidence و transition نهایی.

**نکته تراکنشی:** D1 مرکزی و Durable Object/Provider state یک تراکنش اتمیک مشترک ندارند. این توالی هنوز قرارداد اجرایی تراکنش نیست؛ پیش از implementation باید failure windowهای بین هر مرحله، crash recovery، CAS و ordering با test vector/fault injection ثابت شوند. هیچ مرحله‌ای نباید با حدس موفق اعلام شود.

## ۶. مرز با Admission Gate و Quota Ledger

- Provider RPC فقط مدیریت/گزارش منابع Data Plane متعلق به Provider را انجام می‌دهد.
- Admission Gate در Control Plane تصمیم می‌گیرد آیا Subscription می‌تواند اتصال جدید بپذیرد.
- Worker Coordinator ظرفیت اتصال و slotهای Worker را مدیریت می‌کند.
- Quota Ledger مالک Session/Grant و settlement سهمیه است.
- گزارش revoke، drain یا usage از Provider فقط evidence ورودی است؛ به‌تنهایی Grant را settle، reservation را آزاد یا Coordinator را close نمی‌کند.
- هر lifecycle که بر admission اثر دارد باید از Gate barrier مصوب G1–G7 عبور کند؛ Provider حق دور زدن آن را ندارد.

## ۷. گیت‌های پیش از JSON Schema و Test Vectors

- [x] Provider/Worker/Source/Assignment از هم تفکیک شدند.
- [x] audience دقیق Worker و Registry resolution طراحی شد.
- [x] سه scope fencing طراحی شد.
- [x] operationهای مجاز و ممنوع نسخه MVP مشخص شدند.
- [x] تفاوت nonce replay و command idempotency ثبت شد.
- [ ] منبع authoritative هر epoch و CAS/transaction semantics در Registry/Journal تعیین شود.
- [ ] recovery بین Control Plane journal و Provider effect برای هر operation به‌صورت جدا طراحی شود.
- [ ] ماتریس authorization به test vector مثبت/منفی تبدیل شود.
- [ ] canonical envelope و JSON Schema پس از تثبیت موارد بالا نهایی شود.
- [ ] crypto fixtures، cross-worker audience، command conflict و stale fencing در Runtime هدف اجرا و نتایج ثبت شوند.

## ۸. مرز ایمنی

- این سند فقط طراحی معماری است.
- هیچ کد، تست، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا Cloudflare resource تغییر نکرده است.
- هیچ Deploy، Production activation یا PR merge انجام نشده است.
