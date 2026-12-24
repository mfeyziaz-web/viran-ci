# مشاهده و تطبیق امن Secretهای Data Plane

این مرحله فقط یک API خواندنی برای فهرست‌کردن metadata مربوط به Secret bindingهای Worker اضافه می‌کند.

## API مورد استفاده

`GET /accounts/{account_id}/workers/scripts/{script_name}/secrets`

قرارداد OpenAPI کلادفلر فیلدهای مقدار Secret Text و داده کلید خصوصی را `writeOnly` مشخص می‌کند. بنابراین وجود نام و نوع Binding به معنی امکان خواندن یا اثبات تطابق مقدار آن نیست.

## قواعد مشاهده

- فقط metadata مربوط به نام‌های `VIRAN_DP_*` به caller بازگردانده می‌شود.
- مقدار Secret Text، داده کلید خصوصی و هر فیلد ناشناخته از خروجی حذف می‌شود.
- پاسخ معتبر که Binding هدف را ندارد، `confirmed_absent` است.
- اگر Binding هدف وجود داشته باشد، نتیجه `present_unverifiable` است؛ نه `applied`.
- خطای شبکه، پاسخ نامعتبر، مجوز ناکافی یا خطای Provider هرگز به‌عنوان نبودن Binding تفسیر نمی‌شود.
- این مرحله هیچ Journal row را تغییر نمی‌دهد و هیچ درخواست نوشتن/حذف به Cloudflare نمی‌فرستد.

## محدودیت مهم

برای Secret Textهای write-only، مشاهده وجود Binding نمی‌تواند digest مقدار مطلوب را با مقدار واقعی مقایسه کند. در نتیجه وضعیت `outcome_unknown` با مشاهده صرفِ وجود Binding حل نمی‌شود و باید fail-closed باقی بماند. فقط مشاهده معتبرِ نبودن Binding می‌تواند مبنای reconciliation به `planned` و تلاش مجدد کنترل‌شده در مرحله‌ای جداگانه باشد.

## مرزهای ایمنی

- هیچ حساب یا منبع واقعی Cloudflare در این PR خوانده یا تغییر داده نمی‌شود؛ تست‌ها از fetch ساختگی استفاده می‌کنند.
- هیچ Secret، Worker، Durable Object، Route، Cron Trigger یا binding واقعی ساخته/تغییر داده نمی‌شود.
- هیچ Source فعال نمی‌شود و این قابلیت به معنی آماده بودن Data Plane نیست.
