# VIRAN — تصمیم معماری G5: سلامت Worker و هماهنگی چند Subscription

**وضعیت:** تأییدشده توسط مالک پروژه در 2026-12-26  
**نوع تغییر:** ثبت تصمیم معماری؛ بدون مجوز پیاده‌سازی

## تصمیم مصوب

مدیریت وضعیت نهایی سلامت Worker که بر چند Subscription اثر می‌گذارد، باید از طریق یک Lifecycle Intent پایدار و fan-out مستقل برای هر Subscription انجام شود.

برای هر Subscription وابسته:

1. Subscription در فهرست اثرپذیرهای Intent ثبت شود.
2. Admission Gate همان Subscription با فرمان پایدار و idempotent به وضعیت `closing` منتقل شود.
3. پذیرش‌های قبلی تعیین‌تکلیف شوند؛ نتیجه نامشخص مانع عبور از barrier است.
4. پیشرفت هر Subscription به‌صورت مستقل و قابل بازیابی ثبت شود.
5. فقط پس از تأیید barrier همان Subscription، تغییر terminal مربوط به Assignment آن اعمال و از D1 خوانده و تأیید شود.

## تفکیک وضعیت‌ها

- **وضعیت فیزیکی Worker:** واقعیت سلامت/دسترس‌پذیری Worker؛ نباید به‌عنوان اثبات تکمیل هماهنگی تلقی شود.
- **وضعیت Lifecycle Intent:** پیشرفت fan-out، خطاهای جزئی، موارد باقی‌مانده و امکان بازیابی.
- **وضعیت هر Subscription و Assignment:** فقط پس از Gate barrier و D1 CAS/readback معتبر تغییر می‌کند.

## بازیابی و عدم قطعیت

- Intent باید شناسه پایدار، ورودی اثرپذیرهای مشخص، فرمان‌های idempotent و رسیدهای قابل بازیابی داشته باشد.
- شکست یا قطع اجرا پس از پیشرفت بخشی از fan-out نباید باعث تکرار غیرایمن یا جاافتادن Subscription شود.
- نتیجه نامشخص Gate یا D1 با readback و replay دقیق پیگیری می‌شود؛ زمان سپری‌شده به‌تنهایی موفقیت یا شکست را ثابت نمی‌کند.
- هیچ timeoutی مجوز بستن فرضی عملیات، آزادسازی منابع، یا عبور از barrier نیست.
- سیاست بازگردانی Worker به حالت سالم و بازگشایی Gateها باید از این تصمیم جداگانه و با revision معتبر انجام شود.

## محدوده و وابستگی‌ها

این تصمیم مکمل G1 تا G4 است: Gate مستقل هر Subscription، revision افزایشی مجوز پذیرش، ترتیب Admission و پروتکل Gate-first چرخه‌عمر.

این تصمیم درباره Grant settlement، آزادسازی Coordinator، رفتار اتصال‌های از قبل برقرارشده یا سیاست failover مشتری تصمیم تازه‌ای نمی‌گیرد؛ آن‌ها همچنان تابع شواهد terminal و تصمیم‌های جداگانه‌اند.

## محدودیت مجوز

این سند صرفاً تصمیم معماری را ثبت می‌کند. هیچ مجوزی برای runtime، SQL/DDL، migration، Durable Object binding، secret، route، webhook، scheduler، ساخت منبع Cloudflare، deployment، فعال‌سازی production یا merge صادر نمی‌کند. PR باید Draft/open/unmerged بماند.
