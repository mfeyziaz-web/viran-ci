# ممیزی APIهای D1 و الگوهای SQL برای AST Guard

وضعیت: ممیزی ایستای محدود و تکمیلی؛ بدون تغییر کد  
Commit مبنا: `6db8d1d43096708a042a3e369bf72fd3726c6ec7` (base PR114)  
ارتباط: تکمیل مشخصات `data-plane-lifecycle-ast-guard-spec.fa.md` در PR115

## 1. دامنه و میزان پوشش

در این بررسی، درخت مخزن روی commit مبنا خوانده شد و 35 فایل از 93 فایل اجرایی زیر `src/` به‌صورت هدفمند از نظر الگوهای D1 و SQL بررسی شدند. انتخاب فایل‌ها بر اساس نام/نقش سرویس‌های مرتبط با Data Plane، Commerce، Wallet، Provisioning، Worker Failover، Outbox و Durable Objectها بوده است.

این بررسی **اسکن جامع 93 فایل نیست** و نبود یک الگو در نمونه‌های بررسی‌شده، نبود آن در کل مخزن را ثابت نمی‌کند. قبل از پیاده‌سازی Guard باید inventory ماشینی و کامل روی تمام فایل‌های `src/` انجام شود.

## 2. APIهای واقعی D1 مشاهده‌شده

الگوهای واقعی مشاهده‌شده در فایل‌های بررسی‌شده:

- `D1Database.prepare(sql)`
- `D1Database.batch(statements)`
- `D1PreparedStatement.bind(...values)`
- `D1PreparedStatement.first<T>()`
- `D1PreparedStatement.all<T>()`
- `D1PreparedStatement.run()`
- آرایه‌های `D1PreparedStatement[]` و ساخت batch با `push()`
- helperهایی که یک `D1PreparedStatement` می‌سازند و به batch برمی‌گردانند.

در نمونه بررسی‌شده، استفاده از `D1Database.exec()` مشاهده نشد. اگر این API در آینده استفاده شود، باید به‌عنوان D1 SQL execution شناسایی شود؛ اما تشخیص نباید صرفاً بر نام متد `exec` متکی باشد و باید نوع receiver یا مسیر داده آن احراز شود.

### نمونه فایل‌های مشاهده‌شده

- `src/services/data-plane-source-lifecycle.ts`: prepare/bind/first/all/batch؛ helper `eventStatement` یک statement می‌سازد؛ batch شامل چند INSERT/UPDATE روی جداول محافظت‌شده است.
- `src/services/data-plane-usage-ingestion.ts`: prepare/bind/first و batch با statementهای insert/validate.
- `src/services/data-plane-usage-pinned-key.ts`: query خواندنی با prepare/bind/first.
- `src/services/data-plane-provisioning-journal.ts`: prepare/bind/run/first/all و batch؛ جداول این journal با چهار جدول Source/Key محافظت‌شده یکی نیستند.
- `src/services/quota-ledger-outbox-projection.ts`: ساخت statementها در آرایه، pushهای متعدد و batch.
- `src/services/quota-ledger-outbox-dispatcher.ts` و `src/services/quota-outbox-scheduler.ts`: عملیات prepare/bind/run و queryهای first.
- `src/services/subscription-operator-transitions.ts` و `src/services/order-operator-transitions.ts`: batch از چند statement و queryهای خواندنی.
- `src/services/wallet-deposits.ts` و `src/services/wallet-checkout.ts`: batchهای چندمرحله‌ای شامل چندین INSERT/UPDATE و readback.
- `src/services/worker-failover.ts`: statement factory، آرایه statement و چند batch.
- `src/services/active-credential-issuance.ts` و `src/services/active-credential-resolver.ts`: queryهای D1 با first/all و helperهای دریافت رکورد.
- `src/services/commerce-provisioning-intake.ts` و `src/services/commerce-provisioning-job-runner.ts`: query، statement array و mutation با run.
- `src/services/worker-infrastructure-operations.ts`: batch و queryهای readback.
- `src/services/admin-bootstrap.ts`: batch چند statement.
- `src/services/product-catalog.ts`: query خواندنی با all.

این نمونه‌ها نشان می‌دهند Guard نباید فقط زنجیره مستقیم یک‌خطی `prepare().bind().run()` را بشناسد؛ باید statementهای ذخیره‌شده در متغیر، آرایه، helper و batch را نیز دنبال کند.

## 3. نبود یک D1 wrapper مرکزی

فایل `src/platform/d1.ts` در commit مبنا فقط تابع `readDatabaseHealth` را دارد که `SELECT 1 AS ok` اجرا می‌کند. این فایل یک wrapper عمومی برای اجرای query یا mutation نیست.

در نمونه‌های بررسی‌شده، سرویس‌ها مستقیماً `D1Database` را از binding دریافت و `prepare/batch` را فراخوانی می‌کنند. بنابراین Guard نباید فرض کند همه SQLها از یک repository یا helper مرکزی عبور می‌کنند.

## 4. تفکیک D1 از Durable Object SQLite

در کد موجود، Durable Objectها از API متفاوت `ctx.storage.sql.exec(...)` استفاده می‌کنند؛ نمونه‌های بررسی‌شده:

- `src/providers/worker-native/connection-coordinator-do.ts`
- `src/providers/worker-native/quota-ledger-do.ts`

این `exec` متعلق به SQLite storage خود Durable Object است و نباید با `D1Database.exec` یکی فرض شود. به‌خصوص بعضی دستورات آن برای ایجاد/تغییر schema داخلی DO هستند؛ نمونه‌هایی با نام جدول/ستون پویا نیز وجود دارد.

برای Guard جداول چهارگانه Source/Key:
- فقط SQL اجراشده از طریق D1 باید در قاعده محافظت از جداول D1 طبقه‌بندی شود.
- receiver باید با TypeScript Type Checker به `D1Database` یا `D1PreparedStatement` قابل انتساب باشد، یا data-flow مستند و قابل اثباتی از آن binding داشته باشد.
- `ctx.storage.sql.exec` نباید به‌عنوان D1 writer گزارش شود.
- این تفکیک به معنی معافیت دائمی DO SQLite از کنترل امنیتی نیست؛ سیاست schema/writer برای storage داخلی DO موضوع جداگانه‌ای است و نباید با این Guard مخلوط شود.

## 5. پیامدهای طراحی برای AST Guard

1. استفاده از TypeScript Program باید با `tsconfig.json` واقعی پروژه و `moduleResolution: Bundler` انجام شود.
2. چون tsconfig هر دو مسیر `src/**/*.ts` و `test/**/*.ts` را include می‌کند، Program می‌تواند برای symbol resolution از پروژه کامل استفاده کند، اما دامنه violationهای Production باید فقط فایل‌های canonical زیر `src/` باشد. تست‌ها نباید به‌عنوان Production writer گزارش شوند.
3. از Type Checker برای تفکیک D1 receiver از Durable Object `SqlStorage` استفاده شود؛ تشخیص متنی `.exec` یا `.run` کافی نیست.
4. parser/tokenizer SQL باید statementهای literal و template literal را تحلیل کند و تشخیص عملیات نوشتن را به متد `run` محدود نکند؛ DML با RETURNING می‌تواند از مسیر `first/all` هم اجرا شود.
5. برای `batch`، Guard باید آرایه‌های مستقیم، آرایه‌های ساخته‌شده با `push`، statement factoryها و helperهایی را که `D1PreparedStatement` برمی‌گردانند دنبال کند.
6. در صورت شکست symbol/type resolution، dynamic SQL غیرقابل تحلیل یا نامشخص بودن نوع receiver، fail-closed اعمال شود؛ ولی خطاهای مربوط به DO SqlStorage نباید به اشتباه به‌عنوان D1 mutation ثبت شوند.
7. Guard باید علاوه بر چهار جدول محافظت‌شده، سایر جدول‌ها را بی‌دلیل مسدود نکند؛ این قاعده یک guard محدود و دقیق برای Source/Key lifecycle است، نه جایگزین policy جامع همه جداول D1.
8. `typescript` در `package.json` dependency مستقیم است (`^7.0.0` در snapshot بررسی‌شده)؛ نسخه اجرا باید از lockfile نصب‌شده بیاید و dependency جدید صرفاً برای AST افزوده نشود.
9. Workflow فعلی `required-ci.yml` تغییرات `src/**`، `test/**`، `scripts/**`، `package.json`، `package-lock.json` و `tsconfig.json` را trigger می‌کند. محل احتمالی Guard در `scripts/**` با path filter فعلی سازگار است؛ با این حال اتصال واقعی به required CI در مرحله پیاده‌سازی باید جداگانه آزموده شود.

## 6. محدودیت‌های این ممیزی

- 35 فایل از 93 فایل بررسی شدند؛ پوشش کامل نیست.
- این بررسی static/read-only بود؛ هیچ تستی اجرا یا تغییری در کد ایجاد نشد.
- هیچ نتیجه‌ای درباره نبود dynamic SQL یا D1 writer در فایل‌های بررسی‌نشده اعلام نمی‌شود.
- این ممیزی احراز هویت یا مجوزدهی زمان اجرا را اثبات نمی‌کند.
- CI موفق PR115 فقط workflow فعلی را روی تغییر مستندات اجرا کرده است؛ چون AST Guard هنوز پیاده‌سازی نشده، آن CI موفقیت خود Guard را اثبات نمی‌کند.

## 7. نتیجه و گیت بعدی

مشخصات باید صریحاً بر تفکیک type-aware بین D1 و Durable Object SqlStorage، ردیابی statementها تا batch، و نبود wrapper مرکزی تکیه کند.

گام بعدی پیش از پیاده‌سازی: تکمیل inventory ماشینی روی تمام فایل‌های `src/`، استخراج همه D1 receiverها و SQL literalها، و تهیه fixtureهای دقیق از الگوهای واقعی repository. پس از آن می‌توان پیاده‌سازی AST Guard را در PR اجرایی جداگانه پیشنهاد کرد.

هیچ کد اجرایی، تست، dependency، Workflow، DDL/Migration، binding، secret، route، scheduler، Cloudflare resource یا deployment در این ممیزی تغییر نکرده است.
