# قرارداد اجرایی پیشنهادی AST Guard و تحلیل شکاف — PR115

وضعیت: تحلیل طراحی؛ هنوز مجوز پیاده‌سازی صادر نشده است.
مبنای بررسی: commit 40909e6c3ff5667e42e016d02795c66c29f00064.

## 1. وضعیت CI و مبنای فنی
- PR115 باز، Draft و ادغام‌نشده است.
- CI run شماره 51995868833 روی commit مبنا با موفقیت کامل شده است: Worker typecheck/runtime، SQLite schema/accounting و All required CI checks.
- این CI فقط workflow موجود را اجرا کرده؛ AST Guard هنوز پیاده‌سازی نشده و موفقیت آن را اثبات نمی‌کند.
- tsconfig.json از moduleResolution=Bundler و strict=true استفاده می‌کند و src/**/*.ts، test/**/*.ts، vitest.config.ts و worker-configuration.d.ts را در Program وارد می‌کند.
- package.json، TypeScript را dependency مستقیم با بازه ^7.0.0 دارد. نسخه واقعی باید از lockfile نصب‌شده و در CI استفاده شود؛ نسخه سراسری یا دانلود runtime مجاز نیست.
- path filter فعلی required CI شامل scripts/**، test/**، src/**، package.json، package-lock.json و tsconfig.json است؛ محل پیشنهادی Guard زیر scripts/ و تست‌ها زیر test/ با آن سازگار است. این موضوع هنوز اجرای واقعی Guard را ثابت نمی‌کند.

## 2. قرارداد دارایی‌های محافظت‌شده
چهار جدول هدف: data_plane_source_instances، data_plane_signing_keys، data_plane_key_challenges و data_plane_source_events.
- هر DML یا DDL روی این چهار جدول از طریق D1 خارج از ماژول Lifecycle تخلف است.
- در خود ماژول Lifecycle نیز DDL ممنوع است؛ Schema فقط از مسیر Migration مستقل تغییر می‌کند.
- SELECT خواندنی خارج از ماژول می‌تواند مجاز باشد؛ نمونه موجود data-plane-usage-pinned-key.ts است.
- نوشتن روی سایر جدول‌های D1 خارج از هدف این Guard است و نباید بی‌دلیل مسدود شود.
- مقصد SQL معیار است، نه نام تابع: نوشتن روی جدول هدف از طریق helper، query builder یا مسیر غیرمستقیم همچنان تخلف است.

مسیر canonical و case-sensitive ماژول مجاز: src/services/data-plane-source-lifecycle.ts.
این فایل چهار تابع حساس را export می‌کند: beginDataPlaneSourceEnrollment، beginDataPlaneKeyRotation، completeDataPlaneKeyChallenge و revokeDataPlaneSource.
این ماژول helper داخلی eventStatement و Statement factory/array نیز دارد؛ بنابراین ردیابی محلی Statement لازم است و جست‌وجوی زنجیره مستقیم prepare().run() کافی نیست.
Allowlist فقط مجوز همین چهار عملیات و نوشتن روی چهار جدول هدف است؛ به معنی اجازه هر عملیات D1 نیست.

## 3. تفکیک D1 از DO SQLite
سه DO شناخته‌شده از ctx.storage.sql.exec() استفاده می‌کنند: connection-coordinator-do.ts، provisioner-replay-do.ts و quota-ledger-do.ts.
این API متعلق به DO SqlStorage است، نه D1. Type Checker باید receiver واقعی را تشخیص دهد. صرف نام exec نباید برای طبقه‌بندی D1 کافی باشد.
اگر نوع receiver حل نشود، Guard باید خطای تشخیص‌ناپذیر با مسیر/موقعیت بدهد. تغییر Schema داخلی DOها خارج از این Guard و نیازمند سیاست مستقل است.

## 4. معماری حداقلی پیاده‌سازی
### A — Program و محدوده فایل‌ها
1. ساخت TypeScript Program از tsconfig.json ریشه با API نسخه نصب‌شده.
2. استفاده از Compiler Host واقعی؛ بدون network، Cloudflare binding، Secret یا اجرای Worker.
3. تحلیل تمام SourceFileهای اجرایی Production زیر src/ پس از canonicalization مسیر.
4. فایل‌های test/ فقط برای symbol/type resolution و fixtureها استفاده شوند؛ هیچ تستی Production violation محسوب نشود.
5. مسیر خارج از ریشه، symlink غیرمنتظره، فایل مفقود در محدوده و خطای parse/type Program باید fail closed کند.

### B — محافظت از Symbolهای Lifecycle
- Symbol declaration چهار تابع حساس از export واقعی ماژول Lifecycle با Type Checker استخراج شود؛ نام identifier به‌تنهایی کافی نیست.
- named/alias/namespace import، property access، re-export، export-star، dynamic import/require literal، call و function reference خارج از allowlist تخلف است.
- هر reference خارج از فایل مجاز تخلف است، حتی اگر call نشود یا به callback/متغیر داده شود.
- تعریف دوم، export غیرمنتظره، انتقال فایل یا تغییر مسیر allowlist باید fail شود.
- مسیر dynamic یا reflection که ممکن است به symbol حساس برسد و قابل resolve نباشد، unresolved و fail شود.
- Guard نباید ادعای اثبات عمومی نبود reflection/runtime code loading داشته باشد؛ الگوهای شناخته‌شده باید ممنوع و غیرقابل تحلیل‌ها fail شوند.

### C — تشخیص D1 و Statement flow
1. Type Checker باید D1Database، D1PreparedStatement و binding واقعی را شناسایی کند؛ نام متغیر db یا نام متد کافی نیست.
2. حداقل این شکل‌ها دنبال شوند: prepare(sql)، statement ذخیره‌شده در متغیر، prepare().bind()، آرایه literal، push(statement)، helper محلی با return type واقعی D1PreparedStatement، و batch(array).
3. helper بین‌فایلی که SQL/Statement را منتقل می‌کند، اگر قابل اثبات نباشد unresolved و fail شود.
4. اجرای DML به run محدود نیست؛ first و all نیز ممکن است SQL دارای RETURNING را اجرا کنند. طبقه‌بندی بر اساس متن SQL و D1 receiver است.
5. batch باید تمام Statementهای آرایه را بررسی کند؛ یک عضو ناشناخته کل batch را unresolved و ممنوع می‌کند.
6. D1Database.exec فقط با اثبات نوع receiver بررسی شود؛ ctx.storage.sql.exec از DO مسیر جدا داشته باشد.

### D — SQL tokenizer و طبقه‌بندی
- tokenizer باید commentهای خطی/بلوکی، string literal، quoted identifier، پرانتز، comma و جداکننده statement را بشناسد.
- identifierهای SQLite/D1 در شکل unquoted، double-quoted، backtick و bracket-quoted پشتیبانی شوند.
- CTE، subquery، چند statement و DML/DDLهای مرتبط پشتیبانی شوند: INSERT، UPDATE، DELETE، REPLACE، UPSERT، CREATE، ALTER و DROP.
- مقصد نوشتن در INSERT INTO، REPLACE INTO، UPDATE و DELETE FROM استخراج شود؛ CTE نباید با جدول واقعی اشتباه شود.
- comment و whitespace نباید keyword یا نام جدول را از دید Guard پنهان کنند.
- syntax ناشناخته/پشتیبانی‌نشده با مقصد مبهم باید unresolved و fail شود.
- نسخه اول parser کوچک و محدود به grammar واقعی SQL پروژه باشد؛ ادعای parser عمومی SQLite نداشته باشد.
- dependency parser جدید اضافه نشود مگر پس از تصمیم و مجوز مستقل؛ ابتدا tokenizer محدود با dependencyهای موجود ارزیابی شود.

### E — Dynamic SQL
- string literal و template literal بدون interpolation قابل تحلیل‌اند.
- interpolation فقط وقتی قابل قبول است که اثبات شود صرفاً مقدار bind یا بخش غیرساختاری است؛ interpolation در keyword، identifier، table name، SQL fragment یا clause ساختاری ممنوع است.
- concatenation، conditional SQL fragment، array join، helper یا query builder که متن نهایی را غیرقابل اثبات کند، unresolved و fail می‌شود.
- allowlist عمومی برای dynamic SQL ممنوع است؛ هر استثنا باید دقیق، مبتنی بر symbol و فایل، مستند و دارای fixture مثبت/منفی باشد.

## 5. Findingها و Fail-Closed
شناسه‌های پیشنهادی:
- LIFECYCLE_SYMBOL_REFERENCE_OUTSIDE_ALLOWLIST
- LIFECYCLE_SYMBOL_REEXPORT_OUTSIDE_ALLOWLIST
- LIFECYCLE_SYMBOL_DYNAMIC_RESOLUTION
- PROTECTED_D1_TABLE_WRITE_OUTSIDE_ALLOWLIST
- PROTECTED_D1_TABLE_DDL
- PROTECTED_D1_SQL_DYNAMIC
- D1_STATEMENT_FLOW_UNRESOLVED
- D1_RECEIVER_TYPE_UNRESOLVED
- SQL_SYNTAX_UNSUPPORTED
- PROGRAM_OR_PATH_RESOLUTION_FAILED
- GUARD_FIXTURE_OR_RULESET_FAILURE

هر Finding شامل rule ID، path نسبی canonical، line/column، symbol/table، pattern class، توضیح امن و راهنمای رفع باشد. متن کامل SQL، bind values، Secret، key، credential، UUID مشتری و payload چاپ نشود.
خروجی deterministic باشد و بر اساس path، line، column و rule ID مرتب شود.

## 6. مرز interprocedural
تحلیل data-flow بین‌فایلی کامل برای helperهای arbitrary در MVP تضمین نمی‌شود.
- تحلیل کامل import/symbol graph برای چهار تابع حساس الزامی است.
- Statement flow در همان تابع/بلوک و helper مستقیم با return type قابل حل دنبال شود.
- اگر Statement یا SQL از مرز تابع/فایل عبور کند و مقصد یا نوع قابل اثبات نباشد، fail closed شود.
- تحلیل‌گر عمومی JavaScript ساخته نشود؛ الگوی ناشناخته‌ای که مسیر محافظت‌شده را پنهان کند unresolved است.

## 7. ماتریس تست حداقلی
### مثبت
1. SELECT ثابت از Source/Signing Key در فایل مصرف‌کننده.
2. DML ثابت روی چهار جدول در ماژول Lifecycle با factory، آرایه، push و batch.
3. D1 query روی جدول غیرمحافظت‌شده خارج Lifecycle بدون false positive.
4. DO ctx.storage.sql.exec بدون طبقه‌بندی D1.
5. fixtureهای test که API Lifecycle را import/call می‌کنند بدون Production finding.
6. comment، quoted identifier و CTE با مقصد غیرمحافظت‌شده بدون false positive.

### منفی
1. هر چهار DML روی هر چهار جدول خارج Lifecycle.
2. DDL روی جدول‌های هدف حتی داخل Lifecycle.
3. DML با RETURNING که از first یا all اجرا می‌شود.
4. batch با statement هدف از طریق آرایه، push یا helper.
5. alias/namespace import، re-export و export-star از چهار تابع.
6. dynamic import و require literal به ماژول Lifecycle.
7. پاس دادن function reference به callback/متغیر.
8. SQL با نام جدول dynamic، concatenation یا template interpolation ساختاری.
9. D1 receiver یا Statement flow غیرقابل resolve.
10. SQL syntax ناشناخته/چند statement با مقصد مبهم.
11. انتقال allowlist یا اضافه شدن writer دوم.
12. خطای parse و Type Checker.
13. تغییر fixture/rule که Guard یا path filter را دور می‌زند.

### یکپارچگی CI
- Guard روی تغییر src/ اجرا شود؛ تغییر Guard، fixture/test، tsconfig و package lock نیز آن را اجرا کند.
- Guard به‌صورت check مستقل در required workflow ظاهر شود و job تجمیعی آن را الزامی بداند.
- تست منفی باید ثابت کند PR دارای writer غیرمجاز نمی‌تواند required checks سبز بگیرد.
- کنترل deployment-blocked فعلی همچنان برقرار بماند؛ Guard نباید deploy را فعال کند.

## 8. موارد باز
1. سازگاری و پایداری Compiler API در TypeScript 7.0 باید با نسخه دقیق lockfile و prototype read-only/ایزوله بررسی شود.
2. کفایت tokenizer محدود بدون dependency جدید باید با استخراج همه SQL literalهای واقعی چهار جدول آزموده شود.
3. مرز helperهای بین‌فایلی باید با fixture واقعی تثبیت شود؛ پیشنهاد MVP در این سند unresolved را fail می‌کند.
4. کنترل DO SqlStorage schema/writer یک ADR مستقل است و نباید ضمنی وارد این Guard شود.
5. AST Guard مسیرهای جدید را متوقف می‌کند، اما Authorization Context اجباری در runtime موضوع جداگانه PR112 و برنامه اجرایی مستقل است.

## 9. گیت اجرا
این سند قرارداد پیشنهادی را کامل می‌کند، نه اینکه Guard را اجرا کند. پس از بازبینی طراحی و مجوز اجرایی مستقل، می‌توان PR جداگانه برای prototype/implementation/test/CI آماده کرد.
تا آن زمان Runtime source، Test، dependency، Workflow، DDL/Migration، binding، secret، route، scheduler، Cloudflare resource و deployment تغییر نمی‌کنند. PR115 Draft/open/unmerged باقی می‌ماند.