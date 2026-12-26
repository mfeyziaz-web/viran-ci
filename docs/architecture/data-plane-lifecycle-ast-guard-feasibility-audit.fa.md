# گزارش امکان‌سنجی اولیه AST Guard و تثبیت زنجیره ابزار

تاریخ بررسی: 2026-12-26  
مبنای بررسی: شاخه `design/data-plane-lifecycle-ast-guard-spec`، commit قبلی `8e172f35a1def45838bb748c958940d260014d21` و اجرای CI شماره 241.

## نتیجه اجرایی

ساخت یک AST Guard مستقل با TypeScript Compiler API از نظر معماری **قابل انجام به نظر می‌رسد** و با وابستگی اعلام‌شده فعلی نیاز ذاتی به کتابخانه AST جدید ندارد. اما امکان‌سنجی نسخه‌ای هنوز قطعی نیست: نسخه دقیق TypeScript نصب‌شده در CI از شواهد در دسترس قابل استخراج نبود و فایل lock در شاخه بررسی‌شده وجود نداشت. بنابراین هنوز نباید ادعا کرد API نسخه واقعی CI آزمایش یا تثبیت شده است.

## شواهد قابل تأیید

- `package.json` وابستگی مستقیم `typescript: ^7.0.0` را اعلام می‌کند؛ این یک بازه نسخه است، نه نسخه دقیق resolve‌شده.
- Workflow با Node.js 22 اجرا می‌شود و دستور نصب آن `npm install --no-audit --no-fund` است.
- در شاخه و commit بررسی‌شده، `package-lock.json` وجود ندارد؛ درخواست فایل از GitHub با 404 پاسخ داده شد.
- گزارش job فقط نصب 84 بسته را ثبت می‌کند و نسخه دقیق TypeScript را چاپ نمی‌کند. بنابراین نسخه resolve‌شده این اجرای CI را نمی‌توان از log فعلی اثبات کرد.
- `tsconfig.json` از `moduleResolution: Bundler`، حالت `strict` و ورودی‌های `src/**/*.ts` و `test/**/*.ts` استفاده می‌کند. Guard باید Program را از پیکربندی واقعی پروژه بسازد، ولی فقط فایل‌های Production در `src/` را به‌عنوان هدف نقض بررسی کند.
- Workflow مسیر `scripts/**` را در فیلترهای PR و Push دارد؛ محل احتمالی ابزار آینده می‌تواند در این مسیر باشد، اما ادغام آن با CI هنوز انجام یا آزموده نشده است.
- اجرای CI شماره 241 روی commit مبنا کامل و موفق بود: SQLite schema/accounting، Worker typecheck/runtime و required gate همگی success شدند. این موفقیت، آزمون AST Guard نیست؛ چون Guard هنوز پیاده‌سازی نشده است.

## ارزیابی فنی

1. **Compiler API:** با توجه به وابستگی مستقیم TypeScript، استفاده از `typescript` و `createProgram` / Type Checker بدون افزودن وابستگی جداگانه، مسیر ترجیحی است.
2. **تشخیص D1:** تشخیص صرفاً بر اساس نام متدهایی مانند `prepare` یا `exec` کافی نیست. باید نوع receiver با Type Checker به D1Database/D1PreparedStatement متصل شود تا `ctx.storage.sql.exec` در Durable Object اشتباهاً D1 شمرده نشود.
3. **ردیابی Statement:** جریان Statement باید دست‌کم از متغیرها، `bind`، آرایه‌ها، `push`، helperها و `batch` دنبال شود؛ نتیجه‌های `first`، `all` و `run` نیز می‌توانند حامل DML باشند.
4. **SQL:** tokenizer محدود و مستندشده لازم است؛ تشخیص باید CTE، comment، quoted identifier، UPSERT، DML با RETURNING، چند statement و DDL را پوشش دهد. SQL پویا یا جریان غیرقابل‌تحلیل باید fail-closed باشد، نه اینکه بی‌خطر فرض شود.
5. **مرز تحلیل:** فقط ماژول Lifecycle مجاز می‌تواند writerهای چهار جدول محافظت‌شده را داشته باشد. تست‌ها و fixtureهای `test/` نباید با Production source اشتباه شوند. SQLite داخلی DO همچنان نیازمند سیاست جداگانه است.
6. **محدودیت:** AST و Type Checker به‌تنهایی اثبات امنیت runtime، reflection یا رفتار کد تولیدشده نیستند؛ باید همراه تست‌های integration و جست‌وجوی تکمیلی استفاده شوند.

## موانع پیش از ساخت prototype

- تثبیت نسخه دقیق TypeScript با lockfile قابل بازتولید یا سازوکار معادل و ثبت نسخه نصب‌شده در CI.
- اجرای یک probe کوچک و بی‌اثر که فقط نسخه TypeScript، دسترسی به Compiler API، بارگذاری tsconfig و تشخیص نوع D1 در برابر DO SqlStorage را گزارش کند.
- تعریف fixtureهای مثبت/منفی برای import/re-export/dynamic import و مسیرهای Statement/SQL پیش از اتصال به CI.
- تعیین رفتار fail-closed برای هر مسیر TypeScript/SQL که Type Checker یا تحلیل جریان قادر به resolve آن نیست.

## مرز اختیار و وضعیت

این گزارش صرفاً امکان‌سنجی مستنداتی است. هیچ کد اجرایی، تست، dependency، lockfile، workflow، DDL/migration، binding، secret، route، scheduler یا Cloudflare resource تغییر نکرده است. هیچ deployment، production activation یا merge انجام نشده است. ساخت prototype یا تغییر زنجیره نصب/CI نیازمند مجوز اجرایی جداگانه است.
