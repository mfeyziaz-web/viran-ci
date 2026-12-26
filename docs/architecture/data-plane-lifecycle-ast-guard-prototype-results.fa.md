# نتیجه prototype ایزوله AST Guard — تفکیک D1 و DO SqlStorage

تاریخ اجرا: 2026-12-26  
PR: #115 — همچنان Draft / open / unmerged  
Commit مبنای اجرای موفق: `d1fec55dd693f4458f9789b14ded3ddd51e14d71`

## نتیجه

**Prototype محدود با موفقیت اجرا شد.** TypeScript Compiler API در محیط CI با استفاده از بسته سازگاری TypeScript 6 در کنار TypeScript 7 بارگذاری شد و Type Checker توانست فراخوانی‌های D1 را از SQLite داخلی Durable Object تفکیک کند.

## یافته نسخه‌ها

- Node.js: `v22.24.0`
- نسخه resolve‌شده بسته اصلی `typescript`: `7.1.2`
- نسخه API سازگار برای ابزار AST: `6.0.3` از `@typescript/typescript6`
- ورودی اصلی TypeScript 7 فقط نسخه را در اختیار Probe گذاشت و API قدیمی مانند `sys` و `createProgram` در دسترس نبود.
- نصب `@typescript/typescript6` فقط در محیط موقت GitHub Actions و با `--no-save --no-package-lock` انجام شد؛ `package.json`، lockfile و وابستگی‌های ثبت‌شده مخزن تغییر نکردند.
- بسته سازگاری، API لازم شامل `createProgram`، `getTypeChecker` و Compiler Host را در اختیار Probe گذاشت.

## خروجی قابل اندازه‌گیری

Probe تمام 93 فایل اجرایی زیر `src/` را با Program ساخته‌شده از `tsconfig.json` بررسی کرد.

| شاخص | نتیجه |
|---|---:|
| فایل‌های Production بررسی‌شده | 93 |
| گیرنده‌های D1 برای `prepare` | 245 |
| گیرنده‌های D1 برای `batch` | 21 |
| گیرنده‌های DO SQLite از نوع `SqlStorage.exec` | 40 |
| گیرنده‌های نامشخص | 0 |
| فراخوانی‌های نوع‌دار دیگر | 1 |

مورد نوع‌دار دیگر، `RegExp.exec` در `src/services/data-plane-usage-ingestion.ts` بود و به‌درستی به‌عنوان D1 یا DO طبقه‌بندی نشد.

## CI

- Workflow مستقل: `VIRAN isolated AST Guard prototype`
- اجرای موفق نهایی: run `#6`، شناسه `52001029910`
- Job: `TypeScript and D1 versus DO type probe`
- وضعیت اجرای Probe: success

این Workflow فقط روی push شاخه PR115 و تغییرات مسیر `experiments/ast-guard-prototype/**` یا فایل Workflow خودش اجرا می‌شود. هیچ Secret، Cloudflare remote binding یا عملیات استقرار در آن وجود ندارد.

## محدودیت‌های مهم

این موفقیت فقط **امکان‌سنجی Compiler API و تشخیص نوع receiver** را ثابت می‌کند؛ AST Guard نهایی نیست و هنوز موارد زیر را انجام نمی‌دهد:

1. تشخیص Symbol دقیق چهار تابع Lifecycle و همه مسیرهای import/re-export/dynamic import.
2. ردیابی Statement از `prepare` تا `bind`، متغیر، آرایه، helper و `batch`.
3. Tokenize و تحلیل SQL برای چهار جدول محافظت‌شده، DML/DDL، CTE، UPSERT و SQL پویا.
4. اثبات هویت D1 بر اساس Symbol/declaration به‌جای اتکای اولیه به نام نوع قابل نمایش.
5. fixtureهای مثبت/منفی و اثبات fail-closed در صورت unresolved شدن نوع یا جریان داده.

بنابراین خروجی صفر unresolved در این Probe به معنی اثبات نبود همه مسیرهای ناشناخته در کل برنامه نیست.

## گام فنی بعدی

پیش از تبدیل Probe به Guard، باید تشخیص D1 و SqlStorage از روی Symbol و declaration واقعی در Type Checker تثبیت شود؛ سپس یک مرحله محدود برای کشف SQLهای چهار جدول محافظت‌شده و جریان Statement داخل Lifecycle اضافه شود. اتصال به required CI اصلی و اعمال enforcement همچنان جداگانه و خارج از این prototype است.

## مرز تغییرات

- فقط دو فایل prototype و یک Workflow آزمایشی مستقل در شاخه PR115 اضافه/اصلاح شدند.
- هیچ فایل Runtime در `src/`، تست محصول، Migration، DDL، binding، Secret یا تنظیم Cloudflare تغییر نکرد.
- هیچ deployment، production activation یا Merge انجام نشد.
