# طراحی Control Plane Command Journal و هماهنگی دوطرفه با Provider

**وضعیت:** سند طراحی در PR110؛ برای بازبینی معماری.  
**مبنا:** قرارداد Provider Command Journal و Readback، قرارداد RPC، D1–D10 و G1–G7.  
**محدودیت:** فقط طراحی؛ بدون Runtime، تست، JSON Schema اجرایی، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا Cloudflare resource.

## ۱. هدف و مرز Authority

Control Plane به Journal مستقل خود نیاز دارد تا intent تجاری/عملیاتی، مجوز، target، policy snapshot و وضعیت هماهنگی فرمان را نگه دارد. این Journal مرجع اجرای محلی Provider نیست.

| حوزه | Authority |
|---|---|
| مجاز بودن عملیات و scope هدف | Control Plane Registry + authorization decision |
| intent صادرشده و نسل‌های مجاز | Control Plane Command Journal در D1 |
| claim و اجرای محلی command | Provider Command Journal |
| وضعیت واقعی resource متعلق به Provider | Provider authoritative resource store و operation-specific readback |
| سلامت/ظرفیت پذیرفته‌شده برای allocation | Control Plane پس از اعتبارسنجی observationها |
| Assignment مرکزی و lifecycle آن | Control Plane D1 با Gate barrier برای تغییرات مؤثر بر admission |
| Session/Grant و settlement | Quota Ledger DO |
| اتصال/slot و terminal lifecycle | Connection Coordinator DO با evidence مستقل |
| جلوگیری از nonce replay | Replay DO؛ نه Journal فرمان |

Control Plane Journal نمی‌تواند با نوشتن succeeded، اثر Provider را اثبات کند. Provider Journal نیز نمی‌تواند به‌تنهایی Assignment مرکزی، Subscription، Grant یا ظرفیت تجاری را تغییر دهد.

## ۲. رکورد منطقی Control Plane Command Journal

این مدل مفهومی است و DDL نیست.

### ۲.۱ مشخصات immutable intent

هر intent باید پیش از dispatch و در یک commit پایدار D1 ثبت شود:

- commandId یکتا و غیرقابل‌تغییر
- contractVersion، operation و messageType
- issuerServiceId و signingKeyId
- providerId، workerId و assignmentId مستعار در صورت کاربرد
- targetKind، targetId و targetScope
- payloadHash و digest بدنه canonical/امضاشده
- providerSecurityEpoch، workerLifecycleGeneration و assignmentGeneration متناسب با scope
- policySnapshotRef و authorizationDecisionRef
- issuedAt، expiresAt و correlationId
- createdAt و actor/source درخواست
- رابطه supersedesCommandId در صورت فرمان جایگزین مجاز

تمام پارامترهای اثر و target باید قبل از dispatch immutable شوند. تغییر target، payload، policy یا fencing مستلزم intent و commandId جدید است؛ و ایجاد فرمان جدید برای دور زدن uncertain ممنوع است.

### ۲.۲ وضعیت orchestration و history

فیلدهای قابل تغییر:

- orchestrationState و stateRevision
- dispatchAttempt metadata
- lastProviderState و lastProviderStateRevision
- lastReadbackClassification و evidence reference
- lastObservedProviderEpoch/WorkerGeneration/AssignmentGeneration
- nextReconciliation eligibility و lease/claim generation برای recovery worker
- errorClass و نتیجه عمومی غیرحساس
- created/updated/terminal timestamps

هر تغییر state باید با transition history append-only ثبت شود. یک رکورد mutable بدون تاریخچه کافی نیست. Recovery worker فقط با claim اتمیک/CAS و fencing می‌تواند orchestrationState را جلو ببرد.

## ۳. ماشین حالت Control Plane

| State | معنا | اقدام مجاز |
|---|---|---|
| prepared | داده و policy آماده شده ولی intent هنوز dispatch نشده | اعتبارسنجی نهایی؛ هنوز اثر خارجی مجاز نیست |
| intent_committed | intent immutable در D1 پایدار شده | dispatch همان commandId |
| dispatching | درخواست به Provider فرستاده شده یا ارسال آن آغاز شده | دریافت پاسخ یا query وضعیت |
| provider_accepted | Provider همان command را durable claim کرده | انتظار اجرای اثر و readback |
| provider_running | Provider اجرای اثر را گزارش کرده | query/readback؛ بدون command جایگزین |
| uncertain | نتیجه dispatch/effect/readback مبهم است | فقط reconciliation و query |
| reconciling | recovery worker یک تلاش fenced را claim کرده | query هر Authority و تطبیق evidence |
| succeeded | Provider effect و readback لازم تأیید شده و Control Plane transition مجاز را ثبت کرده | replay نتیجه؛ بدون اجرای دوباره |
| failed_terminal | شکست/عدم اثر با evidence کافی ثابت شده و transition مرکزی سازگار ثبت شده | replay نتیجه؛ فرمان جدید فقط با intent جدید |
| rejected | مجوز/اعتبارسنجی پیش از dispatch رد شده | بدون effect؛ audit |

قواعد:
- intent_committed پیش‌شرط هر dispatch است.
- HTTP 2xx یا provider_accepted به معنای succeeded نیست.
- timeout، 5xx، connection reset یا پاسخ گم‌شده پس از dispatch، uncertain است مگر عدم dispatch به‌طور معتبر ثابت شود.
- state دیررس با stateRevision و fencing تطبیق داده می‌شود؛ پاسخ قدیمی حق عقب‌بردن state را ندارد.
- terminal state با timeout یا نبود داده در یک projection بازنویسی نمی‌شود.
- اگر D1 commit نتیجه نامعلوم باشد، ابتدا D1 با commandId خوانده می‌شود؛ commandId جدید ساخته نمی‌شود.

## ۴. پروتکل هماهنگی دو Journal

### ۴.۱ مسیر عادی mutation

1. احراز هویت caller و خواندن Registry/Assignment/Worker.
2. ارزیابی operation allowlist، lifecycle، ownership و fencing.
3. تثبیت policy snapshot و ساخت envelope نهایی.
4. ثبت intent immutable در D1 و transition به intent_committed.
5. dispatch درخواست امضاشده با commandId ثابت و nonce تازه.
6. Provider امضا، audience، Registry، authorization، expiry و fencing را بررسی می‌کند.
7. Provider به‌صورت اتمیک commandId/hash/target/fencing را claim می‌کند.
8. Provider effect را اجرا می‌کند و state/receipt محلی را ثبت می‌کند.
9. Control Plane با همان commandId، وضعیت Provider را می‌خواند؛ برای mutation حساس، readback منبع هدف نیز الزامی است.
10. Control Plane پاسخ، evidence، target و نسل‌ها را اعتبارسنجی می‌کند.
11. فقط پس از evidence کافی، transition نهایی در D1 commit می‌شود.
12. در صورت شکست commit یا پاسخ مبهم، intent حفظ و reconciliation اجرا می‌شود؛ effect دوباره اجرا نمی‌شود.

### ۴.۲ مرز اتمیک

D1 Control Plane و Provider Journal یک تراکنش اتمیک مشترک ندارند. این پروتکل saga/reconciliation است، نه distributed transaction و نه exactly-once.

ثبت intent قبل از dispatch، پنجره «اثر بدون intent» را می‌بندد؛ اما پنجره «اثر Provider انجام شد و پاسخ/ثبت مرکزی گم شد» را حذف نمی‌کند. آن پنجره با Provider Journal، readback و retry همان commandId حل می‌شود.

### ۴.۳ امضای پاسخ و تطبیق

پاسخ Provider فقط وقتی قابل پذیرش است که موارد زیر همگی تطبیق کنند:

- signature و keyId معتبر و هنوز revoked نشده باشد؛
- Provider ID، Worker audience و Source Instance با Registry منطبق باشند؛
- commandId، operation و payloadHash دقیقاً برابر intent باشند؛
- target و fencing tuple همان مقادیر مجاز را داشته باشند؛
- Provider stateRevision از آخرین revision پذیرفته‌شده عقب‌تر نباشد؛
- readback evidence برای آن operation کافی، تازه و کامل باشد؛
- پاسخ حاوی ادعای خارج از scope نباشد.

پاسخ معتبر رمزنگاری‌شده با target یا generation اشتباه، رد و audit می‌شود.

## ۵. الگوریتم reconciliation

Recovery worker مالک حقیقت نیست؛ فقط coordinator خواندن و تطبیق Authorityهاست.

1. intent را با commandId از D1 بخواند.
2. با CAS/fencing یک recovery claim بگیرد؛ دو recovery worker نباید هم‌زمان نتیجه را commit کنند.
3. Registry و generationهای فعلی را بخواند.
4. اگر command revoked/expired/stale شده، effect جدید نفرستد؛ وضعیت قبلی را readback کند.
5. Provider Command Journal را با همان commandId query کند.
6. در صورت نیاز operation-specific resource readback را جداگانه بخواند.
7. تمام evidenceها را از نظر signature، identity، target، hash، revision، generation و freshness تطبیق دهد.
8. اگر effect و readback معتبرند، فقط transition مرکزی سازگار را commit کند.
9. اگر عدم اثر به‌طور authoritative ثابت و همان command هنوز مجاز است، فقط همان commandId می‌تواند ادامه یابد؛ commandId جدید ساخته نمی‌شود.
10. در هر حالت ناقص، متناقض یا غیرقابل مشاهده، uncertain حفظ شود و دلیل/شواهد ثبت شود.

Backoff یا زمان‌بندی recovery فقط زمان query بعدی را تعیین می‌کند؛ هرگز مجوز اجرای دوباره effect، بستن Gate، settlement Grant یا آزادسازی Coordinator نیست.

## ۶. ماتریس تصمیم در پاسخ‌های متناقض

| D1 Control Plane | Provider Journal | Resource readback | تصمیم |
|---|---|---|---|
| intent_committed | command absent | absent_authoritative | همان command تا قبل از expiry/fencing معتبر قابل dispatch است |
| intent_committed | accepted/running | نامشخص | uncertain؛ فقط query |
| intent_committed | succeeded | matching | امکان ثبت نتیجه مرکزی پس از بررسی نسل و مجوز |
| intent_committed | succeeded | absent یا conflict | تناقض؛ quarantine/uncertain، بدون retry effect |
| intent_committed | uncertain | matching | readback می‌تواند نتیجه را اثبات کند؛ transition فقط با evidence کامل |
| intent_committed | absent | resource matching | اثر یتیم/ناسازگار؛ quarantine؛ عدم ساخت intent جایگزین خودکار |
| succeeded | Provider state قدیمی‌تر | matching تازه با نسل معتبر | state مرکزی عقب‌گرد نمی‌کند؛ تناقض باید audit شود |
| هر state | Registry/key unavailable | هر نتیجه | mutation متوقف؛ پذیرش نتیجه جدید ممنوع |
| expired/stale intent | هر state | هر نتیجه | readback برای تعیین وضعیت تاریخی مجاز؛ effect جدید ممنوع |

اگر D1 می‌گوید succeeded ولی Provider readback بعدی متناقض است، D1 نباید بی‌ردپا به failed برگردد. یک incident/reconciliation record جدید ایجاد می‌شود؛ تصمیم اصلاحی باید با transition جدید، شواهد و اختیار معتبر ثبت شود.

## ۷. رابطه با Assignment و Admission Gate

Provider RPC نمی‌تواند lifecycle مرکزی Assignment را به‌تنهایی تغییر دهد. برای تغییرات مؤثر بر پذیرش اتصال جدید:

1. lifecycle intent مرکزی ساخته می‌شود.
2. Admission Gate همان Subscription بسته می‌شود.
3. ticketهای قبلی resolve می‌شوند؛ unknown ticket مانع ادامه است.
4. تغییر guarded در D1 و readback انجام می‌شود.
5. Provider command برای provision/drain/revoke، در صورت نیاز، با نسل Assignment معتبر dispatch می‌شود.
6. نتیجه Provider با readback تأیید می‌شود.
7. Gate فقط طبق قواعد G1–G7 و پس از تحقق barrier مربوطه باز/بسته می‌ماند.

این توالی به معنی اتمیک شدن Gate، D1 و Provider نیست. Gate closure فقط admission جدید را متوقف می‌کند؛ Grant و Coordinator به شواهد terminal مستقل نیاز دارند.

برای Provider failure یا security incident، fan-out هر Assignment باید durable و قابل resume باشد. پیشرفت جزئی ثبت می‌شود؛ شکست در میانه fan-out نباید باعث فرض تکمیل همه Assignmentها شود.

## ۸. رابطه با Coordinator و Quota Ledger

- Control Plane Journal مجوز اجرای effect Provider را ثبت می‌کند، نه مجوز settlement Grant یا آزادسازی slot.
- Provider revoke/drain/health response به‌تنهایی terminal evidence اتصال نیست.
- Coordinator فقط وضعیت slot/connection خودش را تعیین می‌کند.
- Quota Ledger فقط Session/Grant/reservation/settlement خودش را تعیین می‌کند.
- recovery orchestration باید هر DO را جداگانه بخواند؛ هیچ projection D1 جای readback مستقیم Authority را نمی‌گیرد.
- اگر Coordinator slot رزرو دارد و Ledger نامعلوم است، slot آزاد نمی‌شود.
- اگر Grant صادر شده و Coordinator activation نامعلوم است، Relay شروع نمی‌شود.
- اگر Provider revoke گزارش شده ولی اتصال terminal نشده، Grant و Coordinator uncertain باقی می‌مانند.

## ۹. Outbox و projection

هر رویداد projection باید identity و revision مستقل داشته باشد. Consumer باید:

- eventId را dedupe کند؛
- همان eventId با payload متفاوت را conflict کند؛
- revision قدیمی را رد یا quarantine کند؛
- gap را تشخیص دهد و از Authority اصلی backfill کند؛
- ack را تنها پس از ثبت durable نتیجه projection انجام دهد؛
- replay پس از crash را بدون اثر دوگانه تحمل کند.

D1 projection نباید وضعیت Authority را بازنویسی کند. Outbox delivery، D1 projection و ack سه مرحله قابل شکست‌اند و هرکدام باید جداگانه recovery شوند.

## ۱۰. Manual recovery و superseding command

عملیات دستی فقط از مسیر مجاز Control Plane و با ثبت actor، reason، scope و evidence انجام می‌شود.

- ویرایش مستقیم state یا حذف رکورد uncertain ممنوع است.
- اپراتور نمی‌تواند صرفاً با انتخاب «retry» commandId جدیدی برای همان اثر بسازد.
- اگر intent قبلی قابل ادامه نیست، ابتدا readback و fencing انجام می‌شود.
- فرمان جایگزین باید commandId جدید، رابطه supersedesCommandId، علت، target و generation معتبر داشته باشد.
- superseding command، شواهد و وضعیت فرمان قبلی را حذف نمی‌کند.
- هیچ manual action مجاز نیست Grant، Quota Ledger، Admission Gate یا Coordinator را از مسیر Authority مربوطه دور بزند.

## ۱۱. Fault-injection و معیار پذیرش

1. crash قبل از D1 intent commit؛ هیچ Provider dispatch نباید رخ دهد.
2. crash بعد از intent commit و قبل از dispatch؛ recovery همان commandId را dispatch کند.
3. crash پس از dispatch و قبل از پاسخ؛ Provider Journal query شود، effect تکراری رخ ندهد.
4. Provider effect موفق و D1 commit ناموفق؛ reconciliation همان نتیجه را بازیابی کند.
5. پاسخ دیررس با stateRevision قدیمی؛ D1 state عقب نرود.
6. دو recovery worker هم‌زمان؛ فقط یک claim معتبر و یک transition commit شود.
7. Registry تغییر generation در میانه dispatch؛ command قدیمی fenced شود.
8. Provider Journal absent ولی resource matching؛ quarantine و بدون intent جدید خودکار.
9. Provider succeeded ولی readback conflict؛ uncertain و هیچ transition تجاری انجام نشود.
10. D1 succeeded و Provider readback بعدی conflict؛ incident جدید، بدون پاک‌کردن history.
11. Outbox projection قبل از ack و crash؛ replay بدون double effect.
12. eventهای Outbox خارج از ترتیب؛ revision قدیمی نتواند projection جدید را عقب ببرد.
13. Gate ticket نامعلوم هنگام lifecycle fan-out؛ barrier متوقف بماند.
14. Provider revoke بدون terminal evidence؛ Grant و Coordinator آزاد نشوند.
15. دو recovery worker با claim قدیمی/منقضی؛ fencing جلوی commit قدیمی را بگیرد.
16. manual superseding command در حضور uncertain؛ تا evidence و authorization کامل، dispatch نشود.

هر تست باید پس از restart state هر Authority را جدا بخواند و absence of duplicate effect، absence of unauthorized release و عدم عقب‌گرد revision/generation را اثبات کند.

## ۱۲. گیت‌های باز

- [x] Authority جداگانه Control Plane، Provider و DOها مشخص شد.
- [x] intent immutable و dispatch-after-commit تعریف شد.
- [x] state machine orchestration و قواعد پاسخ دیررس مشخص شد.
- [x] هماهنگی دو Journal و reconciliation بدون exactly-once ادعایی تعریف شد.
- [x] مرز Gate/Assignment، Coordinator، Ledger و Outbox حفظ شد.
- [ ] مدل storage و transaction/CAS واقعی D1 برای Journal طراحی و با concurrency test اثبات شود.
- [ ] mapping دقیق Provider Journal API و readback response به D1 state تثبیت شود.
- [ ] قواعد transition برای هر operation با lifecycle/epoch واقعی تطبیق داده شود.
- [ ] fan-out recovery برای Provider/Worker failure و partial progress formalize شود.
- [ ] retention، clock، expiry و retry policy با داده اندازه‌گیری‌شده تعیین شود.
- [ ] JSON Schema و test vectors پس از بسته‌شدن گیت‌های بالا ساخته شوند.
- [ ] fault-injection در Runtime هدف اجرا شود.

## ۱۳. مرز ایمنی

- این تغییر فقط سند طراحی است.
- هیچ Runtime، تست، schema اجرایی، DDL، Migration، Binding، Secret، Route، Scheduler، Workflow یا Cloudflare resource تغییر نکرده است.
- هیچ حساب Provider یا Production ساخته/فعال نشده است.
- هیچ Deploy، merge یا Production activation انجام نشده است.
- هیچ عدد تازه‌ای برای TTL، retention، retry، clock skew یا ظرفیت تصویب نشده است.
