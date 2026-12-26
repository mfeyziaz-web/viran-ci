# قرارداد مجوزدهی فرمان‌های چرخه‌عمر Data Plane

**وضعیت:** پیشنهاد معماری و ممیزی؛ Draft برای بازبینی.  
**مبنا:** D1–D10، G1–G7 و قرارداد Provider RPC v1.  
**محدودیت:** فقط سند معماری؛ هیچ Runtime، DDL، Migration، Binding، Secret، Route، Scheduler، منبع Cloudflare، Deployment یا Merge تغییر نمی‌کند.

## ۱. یافته‌های ممیزی

توابع فعلی beginDataPlaneSourceEnrollment، beginDataPlaneKeyRotation و revokeDataPlaneSource مقادیر پیش‌فرضی مانند actorType برابر system و actorUserId برابر null می‌پذیرند و اعتبار Actor را عمدتاً از نظر شکل داده بررسی می‌کنند. این بررسی احراز هویت caller نیست و نباید مرز امنیتی تلقی شود.

completeDataPlaneKeyChallenge مالکیت کلید خصوصی متناظر با کلید عمومی ثبت‌شده را برای Challenge اثبات می‌کند؛ اما این اثبات به‌تنهایی مجوز آغاز Enrollment، Rotation یا Revoke و اختیار مدیریتی روی Source نیست.

Handler مربوط به Provisioner Challenge، درخواست امضاشده را با هویت Provisioner، audience، key و replay check اعتبارسنجی می‌کند. این مسیر با Lifecycle Command Authorization یکی نیست. مستندات درباره mounted بودن این مسیر نیز باید با route مشروط واقعی در src/index.ts همسان شود.

در مسیرهای بررسی‌شده، فراخوانی مستقیم از Telegram webhook یا مسیر مشتری به توابع Lifecycle پیدا نشد؛ این نتیجه محدود به مسیرهای بررسی‌شده است و اثبات نبود تمام callerهای غیرمستقیم در کل مخزن نیست.

## ۲. اصل امنیتی

هیچ عملیات حساس Lifecycle نباید بر اساس actorType، actorUserId، sourceInstanceId یا هر فیلد ادعایی در body مجاز شود.

مجوز از ترکیب هویت احراز‌شده caller، permission صریح، scope دقیق، وضعیت جاری، command identity، replay protection و fencing به‌دست می‌آید.

**Actor صرفاً داده Audit است؛ Actor ورودی، credential یا مدرک authorization نیست.**

## ۳. مدل هویت و Authorization Context

### ۳.۱ انواع Principal

| Principal | منشأ هویت | دامنه مجاز |
|---|---|---|
| control_plane_service | امضای سرویس معتبر Control Plane و Registry | فرمان‌های allowlistشده روی منابع مجاز |
| provisioner_service | امضای Provisioner معتبر با audience و scope دقیق | Enrollment/Rotation در محدوده workflow خودش |
| authorized_operator | نشست مدیریتی معتبر و مجوز سمت سرور | عملیات مدیریتی مطابق permission و scope |
| source_key | اثبات possession کلید ثبت‌شده | فقط تکمیل Challenge مشخص؛ نه اختیار مدیریتی عمومی |
| public_customer / telegram_user | هویت عمومی یا Telegram | هیچ دسترسی مستقیم به Lifecycle داخلی |

### ۳.۲ محتوای Context

Context مورداعتماد حداقل شامل principalId، principalType، credentialId/keyId، permissions، scope محدود به Provider/Worker/Source/Key، audience، زمان صدور و انقضا، command/request ID، securityEpoch، fencing generation و نسخه policy است.

این Context فقط توسط verifier مورداعتماد ساخته می‌شود. ساختن آن از body، header تأییدنشده یا Actor ممنوع است. TypeScript branded type یا private constructor صرفاً دفاع کمکی است و جای اعتبارسنجی runtime را نمی‌گیرد.

### ۳.۳ مرز فراخوانی

- توابع Lifecycle برای callerهای حساس نباید Authorization Context را اختیاری کنند.
- مقدار پیش‌فرض system یا admin به‌معنای مجوز نیست.
- API داخلی باید Context معتبر و command metadata را جدا از payload دامنه دریافت کند.
- فقط adapter احراز هویت‌شده مجاز است Context را بسازد.
- نبود verifier، Registry، policy یا fencing state باید fail closed کند.
- هیچ route عمومی یا Telegram handler نباید بتواند Context داخلی بسازد یا Actor را به‌عنوان اختیار مدیریتی تزریق کند.

## ۴. ماتریس مجوز عملیات

| عملیات | Principal مجاز | Permission پیشنهادی | Scope و پیش‌شرط |
|---|---|---|---|
| مشاهده وضعیت Source | Control Plane / Operator مجاز | source.read | Source مشخص؛ داده حداقلی و بدون Secret |
| آغاز Enrollment | Provisioner یا Control Plane مجاز | source.enroll | Provider/Worker مجاز؛ اثبات مالکیت/کنترل و workflow ثبت‌شده |
| تکمیل Enrollment Challenge | کلید Source به‌علاوه workflow مجاز | source.enrollment.complete | Challenge دقیق؛ purpose=enrollment؛ Source/Key/nonce منطبق |
| آغاز Key Rotation | Provisioner یا Control Plane مجاز | source.key.rotate.begin | Source فعال و در scope caller؛ حداکثر یک pending key |
| تکمیل Rotation Challenge | کلید جدید به‌علاوه workflow مجاز | source.key.rotate.complete | Challenge دقیق با purpose=rotation و possession کلید جدید |
| Revoke Source | Control Plane یا Operator دارای اختیار revoke | source.revoke | Source دقیق؛ reason code و command ID |
| Suspend Source | Control Plane یا Operator مجاز | source.suspend | فقط Source در scope؛ توقف پذیرش جدید |
| Resume Source | Control Plane یا Operator مجاز | source.resume | رفع علت، کلید معتبر، reconciliation و شواهد سلامت تازه |
| Quarantine Source | Control Plane امنیتی یا Operator مجاز | source.quarantine | رخداد امنیتی/یکپارچگی مستند |
| امضای Provisioner Challenge | Provisioner احراز‌شده | provisioner.challenge.sign | Provisioner ID و Worker audience دقیق؛ key فعال و replay protection |

نام Permissionها پیشنهادی است و به‌معنای وجود Role یا API اجرایی فعلی نیست.

### ۴.۱ ممنوعیت‌ها

- source_key فقط possession را ثابت می‌کند؛ حق revoke، suspend، resume، quarantine یا آغاز Rotation نمی‌دهد.
- telegram_user و مشتری عمومی حق فراخوانی مستقیم عملیات Lifecycle را ندارند.
- Provisioner فقط در محدوده Provider/Worker/Source ثبت‌شده خود مجاز است.
- source.read مجوز mutation نیست.
- دسترسی به یک Source به تمام Sourceهای Account یا Provider سرایت نمی‌کند.
- هیچ Lifecycle operation اجازه تغییر Wallet، Subscription، Grant، Quota Ledger، Admission Gate یا Coordinator slot را ندارد.
- Revoke یا Quarantine به‌تنهایی اثبات قطع اتصال جاری یا آزادسازی منابع مرکزی نیست؛ G6 و D7 پابرجا هستند.

## ۵. جداسازی اثبات کلید از اختیار عملیاتی

1. Caller دارای permission معتبر، Enrollment یا Rotation را آغاز می‌کند.
2. سیستم intent پایدار، command ID، fingerprint، Source/Key/Challenge ID و purpose را ثبت می‌کند.
3. کلید مورد انتظار و Challenge با TTL سیاست‌گذاری‌شده ایجاد می‌شوند.
4. دارنده کلید خصوصی فقط امضای Challenge دقیق را ارائه می‌کند.
5. verifier امضا، nonce، purpose، Source، Key، نسخه و زمان را بررسی می‌کند.
6. تکمیل Challenge فقط همان intent مجاز را نهایی می‌کند؛ مجوز گسترده‌تری صادر نمی‌شود.
7. نتیجه و audit event به همان command/workflow متصل می‌ماند.

امضای معتبر برای Challenge، Source، purpose یا workflow دیگر قابل استفاده نیست. کلید revoked یا Source غیرمجاز حتی با امضای ریاضی معتبر پذیرفته نمی‌شود.

## ۶. Command identity، idempotency و fencing

هر فرمان مدیریتی تغییردهنده باید پیش از dispatch دارای commandId پایدار، payloadHash canonical، principal و credential صادرکننده، scope دقیق، securityEpoch و lifecycle generation، زمان صدور/انقضا، reason code، correlation ID و policy version باشد.

قواعد:
1. همان command ID و همان hash/operation/target/fencing، نتیجه قبلی را بازمی‌گرداند.
2. همان command ID با hash، operation، target یا fencing متفاوت، conflict قطعی است.
3. retry همان intent باید همان command ID و payload را حفظ کند؛ nonce حمل‌ونقل می‌تواند طبق قرارداد RPC جدید باشد.
4. command ID جدید برای دور زدن وضعیت uncertain ممنوع است.
5. timeout یا پاسخ گم‌شده به شکست قطعی تبدیل نمی‌شود؛ وضعیت uncertain و نیازمند readback/reconciliation است.
6. فرمان قدیمی‌تر از security epoch یا lifecycle generation جاری رد می‌شود.
7. پاسخ دیررس فرمان قدیمی نباید وضعیت جدیدتر را عقب ببرد.
8. ثبت intent و claim باید در برابر رقابت هم‌زمان و restart مقاوم باشد.

Lifecycle Command Journal باید با Provider Command Journal و Control Plane Command Journal سازگار باشد، اما این سه دفتر نباید یک منبع مشترک فرض شوند. مالکیت، شناسه‌ها و مسئولیت recovery هرکدام باید جداگانه مشخص شود.

## ۷. رفتار وضعیت‌ها و عملیات حساس

وجود enumهای suspended یا quarantined در schema به‌معنای وجود مسیر اجرایی Suspend/Resume/Quarantine نیست.

- Suspend عادی: پذیرش جدید را متوقف می‌کند؛ اتصال‌های موجود تابع lifecycle مستقل‌اند.
- Quarantine: در ابهام امنیتی/یکپارچگی admission جدید را fail closed می‌کند و reconciliation را الزامی می‌سازد.
- Resume: فقط با permission مستقل، رفع علت ثبت‌شده، کلید معتبر و شواهد تازه سلامت/reconciliation مجاز است.
- تغییر وضعیت Source نباید Gate را ضمنی باز کند یا Grant/Coordinator capacity را آزاد سازد.

Revoke باید idempotent، محدود به scope و audit‌شده باشد. کلیدها و Challengeهای مرتبط طبق قرارداد Lifecycle باطل می‌شوند. نتیجه نامعلوم Revoke با readback همان command بررسی می‌شود. Revoke کلید/Source به‌تنهایی terminal evidence اتصال‌های جاری نیست. آزادسازی منابع فقط از مسیر مالک آن منابع و با شواهد معتبر G6/D7 انجام می‌شود.

## ۸. Audit و حریم خصوصی

Audit هر عملیات حساس باید شامل command ID، نوع principal، شناسه credential غیرمحرمانه، operation، scope مستعار، نتیجه، reason code، policy version، زمان و correlation ID باشد.

موارد ممنوع در log/audit: private key، Secret، nonce خام، محتوای credential یا payload اتصال، ایمیل، Telegram ID، هویت مشتری، داده مالی و UUID خام مشتری مگر با ضرورت و مجوز جداگانه.

ثبت شکست authorization نیز باید بدون افشای جزئیات حساس انجام شود. شکست ثبت Audit ضروری نباید به fail-open منجر شود.

## ۹. پاسخ خطا و Fail-closed

| وضعیت | نتیجه |
|---|---|
| هویت یا امضای نامعتبر | رد؛ بدون اثر دامنه |
| permission ناکافی | رد؛ audit حداقلی |
| scope یا audience نامنطبق | رد؛ بدون fallback |
| Source/Key revoked یا epoch قدیمی | رد |
| command تکراری با hash یکسان | بازگرداندن وضعیت/نتیجه قبلی |
| command ID با payload متفاوت | conflict و audit |
| Registry یا policy در دسترس نیست | fail closed |
| نتیجه اثر جانبی نامعلوم | uncertain؛ readback با همان command |
| audit ضروری قابل ثبت نیست | عملیات حساس انجام نشود |

## ۱۰. گیت‌های پیش از پیاده‌سازی

1. inventory کامل تمام callerها و call graph توابع Lifecycle در کل مخزن؛
2. انتخاب مرجع هویت Operator و روش نشست/step-up برای عملیات مخرب؛
3. Registry و اثبات مالکیت/کنترل Provider و نگاشت Source→Provider→Worker؛
4. تعریف permission registry و policy versioning؛
5. تعریف Lifecycle Command Journal و مرز آن با دو Command Journal مربوط به Provider RPC؛
6. تعیین security epoch و fencing generation و ترتیب اتمیک بررسی/ثبت؛
7. قرارداد لغو/انقضای Challenge و رفتار پاسخ‌های دیررس؛
8. تعریف Suspend/Resume/Quarantine واقعی یا حذف ادعای پشتیبانی اجرایی؛
9. test vectors و fault injection برای race، replay، stale command، lost response، key revoke و cross-scope access؛
10. اصلاح ناسازگاری مستندات و route واقعی Provisioner Challenge.

تا زمان بسته‌شدن این گیت‌ها، توابع Lifecycle فعلی نباید به‌عنوان API مدیریتی عمومی یا مرز authorization معتبر تلقی شوند.

## ۱۱. معیار پذیرش طراحی

- Actor ورودی یا پیش‌فرض به‌تنهایی authorization محسوب نمی‌شود.
- هر operation یک permission و scope صریح دارد.
- possession کلید از اختیار مدیریتی جداست.
- مشتری و Telegram مسیر مستقیم به Lifecycle داخلی ندارند.
- هر mutation command ID، fingerprint، replay protection و fencing دارد.
- unknown outcome به uncertain می‌رود و فقط با readback معتبر حل می‌شود.
- Suspend/Quarantine/Resume رفتار اتصال موجود و منابع مرکزی را ضمنی تغییر نمی‌دهند.
- Audit بدون Secret و داده هویتی مشتری انجام می‌شود.
- هیچ Provider یا Source نمی‌تواند از scope خود خارج شود.
- تمام گیت‌های پیش از پیاده‌سازی و محدودیت‌های این سند در PR و تست‌های بعدی قابل ردیابی‌اند.


## ۱۲. نتیجه ممیزی Call Graph و نویسندگان D1

**محدوده بررسی:** شاخه \`design/data-plane-lifecycle-command-authorization\`، تمام ۹۲ فایل اجرایی TypeScript/JavaScript زیر \`src/\`، به‌علاوه فایل‌های مرتبط تست Lifecycle، Enrollment و Provisioner Challenge. این بررسی جست‌وجوی ایستا و متنی روی snapshot همین شاخه است؛ جایگزین تحلیل AST، تست Runtime یا اثبات نبود مسیرهای reflection/dynamic loading نیست.

### ۱۲.۱ فراخوانی توابع Lifecycle

- تعریف و export چهار عملیات حساس در \`src/services/data-plane-source-lifecycle.ts\` قرار دارد.
- در سایر فایل‌های اجرایی \`src/\` هیچ import یا فراخوانی برای \`beginDataPlaneSourceEnrollment\`، \`beginDataPlaneKeyRotation\`، \`completeDataPlaneKeyChallenge\` یا \`revokeDataPlaneSource\` پیدا نشد.
- تنها import خارج از فایل Lifecycle، در \`src/services/data-plane-worker-challenge-signer.ts\` است و فقط تابع خالص \`buildDataPlaneKeyChallengeMessage\` را برای ساخت بایت‌های Challenge استفاده می‌کند؛ این import هیچ transition چرخه‌عمری اجرا نمی‌کند.
- در \`src/telegram/webhook.ts\` و \`src/telegram/wallet-commands.ts\` فراخوانی یا import این عملیات پیدا نشد.
- در این snapshot، هیچ route یا handler اجرایی دیگری برای Enrollment، Rotation یا Revoke پیدا نشد.

### ۱۲.۲ نویسندگان جداول Lifecycle

در تمام فایل‌های اجرایی \`src/\`، ارجاع‌های نوشتاری به جداول زیر فقط در \`src/services/data-plane-source-lifecycle.ts\` پیدا شد:

- \`data_plane_source_instances\`
- \`data_plane_signing_keys\`
- \`data_plane_key_challenges\`
- \`data_plane_source_events\`

فایل \`src/services/data-plane-usage-pinned-key.ts\` این داده‌ها را برای اعتبارسنجی/خواندن کلید pin‌شده مصرف می‌کند؛ در آن مسیر، نویسنده Lifecycle یا transition مدیریتی دیگری پیدا نشد.

بنابراین، در محدوده فایل‌های اجرایی بررسی‌شده، نویسنده مستقیم D1 برای این جداول متمرکز در سرویس Lifecycle است. این تمرکز خوب است، اما خود سرویس هنوز مرز authorization ندارد؛ متمرکز بودن writer معادل امن بودن caller نیست.

### ۱۲.۳ Route مربوط به Provisioner Challenge

- \`src/index.ts\` مسیر \`/internal/data-plane/key-challenge\` را فقط وقتی Feature Flag دقیقاً \`true\` باشد به handler متصل می‌کند.
- \`data-plane-provisioner-challenge-handler.ts\` امضای درخواست Provisioner، هویت Provisioner، Worker audience، key ID، timestamp و nonce را بررسی می‌کند و از replay store استفاده می‌کند.
- پس از اعتبارسنجی، handler فقط Challenge را با Worker signing key امضا می‌کند؛ عملیات Enrollment، Rotation، تکمیل Challenge در D1 یا Revoke را فراخوانی نمی‌کند.
- این مسیر authenticated و feature-flag-gated است، اما route عمومی اینترنتی را به‌خودی‌خود private نمی‌کند؛ مرز امنیتی آن همان احراز هویت رمزنگاری‌شده و policy محدود runtime است.
- comment داخل handler که مسیر را mounted نمی‌داند با mount مشروط واقعی در \`src/index.ts\` ناسازگار است و باید در مرحله اصلاح مستندات/کد همسان شود.

### ۱۲.۴ تست‌ها و معنای آن‌ها

- \`test/data-plane-source-lifecycle.test.ts\` توابع Lifecycle را مستقیماً فراخوانی می‌کند تا اتمیک بودن، Challenge، replay، Rotation و Revoke را آزمایش کند.
- \`test/data-plane-source-enrollment-e2e.test.ts\` نیز Enrollment و تکمیل Challenge را مستقیماً در تست فراخوانی می‌کند و برای امضای Challenge از Worker route احراز هویت‌شده استفاده می‌کند.
- این فراخوانی‌های مستقیم در test code، caller عملیاتی Production نیستند و نباید به‌عنوان مسیر Telegram/مشتری تعبیر شوند.
- با این حال، تست‌های فعلی اثبات نمی‌کنند که خود API داخلی Lifecycle در برابر caller فاقد Authorization Context محافظت می‌شود؛ در واقع، قرارداد فعلی توابع چنین Context اجباری‌ای ندارد.

### ۱۲.۵ نتیجه و ریسک باقی‌مانده

**نتیجه محدود و قابل اتکا:** در snapshot بررسی‌شده، مسیر اجرایی Production برای فراخوانی مستقیم Enrollment، Rotation، Challenge completion یا Revoke از Telegram، مشتری یا route دیگری پیدا نشد؛ نویسنده D1 این جداول نیز در فایل Lifecycle متمرکز است.

**ریسک باقی‌مانده:** توابع Lifecycle همچنان export شده‌اند و اعتبار Actor به‌تنهایی احراز هویت نیست. اگر هر caller جدید آن‌ها را import کند، فعلاً مرز اجباری Authorization Context در سطح سرویس مانع فراخوانی غیرمجاز نمی‌شود. پس وضعیت درست «مسیر سوءاستفاده Production در کد فعلی پیدا نشد، اما API سرویس ذاتاً authorization-enforced نیست» است؛ نه «Lifecycle کاملاً امن است».

پیش از پیاده‌سازی باید:
1. تمام callerهای آینده فقط از adapter احراز هویت‌شده عبور کنند؛
2. Authorization Context معتبر برای عملیات حساس اجباری شود و Actor فقط داده Audit باقی بماند؛
3. تست منفی اضافه شود که فراخوانی بدون Context معتبر، با permission ناکافی، scope نامنطبق، principal نامعتبر و fencing قدیمی هیچ اثر D1 ایجاد نکند؛
4. call graph و جداول Lifecycle در CI با guard/static test کنترل شوند تا writer یا caller جدید بدون بازبینی امنیتی اضافه نشود.
