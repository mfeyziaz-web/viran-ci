# ممیزی چرخه عمر انقضای Quota Lease و آزادسازی رزرو

**وضعیت:** گزارش ممیزی کد و Schema موجود در شاخه develop؛ بدون تغییر کد اجرایی یا Migration.  
**هدف:** مشخص‌کردن آنچه امروز واقعاً پیاده‌سازی شده و آنچه برای تصمیم‌گیری انقضای Lease هنوز وجود ندارد.

## 1. یافته‌های قطعی

### 1.1 خود Schema فقط زمان انقضا را ذخیره می‌کند

جدول `quota_leases` در Migration `0001_initial_schema.sql` دارای `issued_at` و `expires_at` است و قید `expires_at > issued_at` دارد. اما این قید به‌تنهایی Lease را در زمان رسیدن به expires_at تغییر وضعیت نمی‌دهد و رزرو اشتراک را آزاد نمی‌کند.

در Triggerهای بررسی‌شده، Trigger مستقلی برای تبدیل Lease فعال به expired در زمان رسیدن به expires_at یا آزادسازی reserved_bytes پیدا نشد.

### 1.2 مسیر Suspend دستی وجود دارد

در `src/services/subscription-operator-transitions.ts`، عملیات suspend در یک `DB.batch`:
1. Assignmentهای زنده را revoke می‌کند.
2. مجموع `remaining_bytes` تمام Leaseهای active اشتراک را از `subscriptions.reserved_bytes` کم می‌کند.
3. Leaseهای active را revoke کرده و `remaining_bytes` را صفر می‌کند.
4. Credentialهای فعال را revoke می‌کند.
5. Audit ثبت می‌کند و Subscription را suspended می‌کند.

Trigger مربوط به `trg_subscription_suspend_requires_safe_shutdown` نیز انتظار دارد در لحظه تغییر وضعیت، Lease فعالی باقی نمانده و reserved_bytes صفر باشد.

این مسیر یک اقدام اپراتوری برای Suspend است؛ معادل سیاست خودکار انقضای Lease نیست.

### 1.3 سیاست انقضای Subscription با Lease expiry یکی نیست

Migration `0004_subscription_transition_guards.sql` گراف وضعیت Subscription و پیش‌شرط‌های Suspend/Reactivate را تعریف می‌کند. در فهرست سرویس‌های `src/services`، سرویس مجزایی برای expire کردن Leaseها یا آزادسازی رزرو صرفاً به علت رسیدن زمان Lease مشاهده نشد.

این ممیزی به معنی نبود هر نوع زمان‌بندی بیرون از فایل‌های بررسی‌شده نیست؛ فقط در Schema، Triggerها و سرویس‌های فعلی بررسی‌شده، چنین مسیر اجرایی مستندی پیدا نشد.

### 1.4 آزمون موجود چه چیزی را پوشش می‌دهد؟

`test/subscription-operator-transitions.test.ts` مسیر Suspend دستی را بررسی می‌کند و وضعیت Subscription، Assignment، Lease و Credential را بعد از آن assert می‌کند.

در تست‌های بررسی‌شده، آزمون اختصاصی برای این موارد پیدا نشد:
- رسیدن زمان به `quota_leases.expires_at` و انتقال Lease به expired.
- آزادسازی رزرو Lease در زمان انقضای خود Lease.
- دریافت گزارش معتبر در مهلت پس از انقضا.
- تعارض میان expiry و settlement که هم‌زمان رخ دهند.
- retry عملیات expiry بدون آزادسازی دوباره رزرو.

## 2. نتیجه معماری

**در وضعیت فعلی نمی‌توان گفت Lease با رسیدن به expires_at خودکار منقضی و رزروش آزاد می‌شود.** ستون زمان انقضا وجود دارد، اما transition و accounting effect متناظر در مسیرهای بررسی‌شده پیاده‌سازی نشده است.

همچنین نباید مسیر Suspend دستی را بدون تغییر طراحی، به عنوان الگوریتم expiry زمان‌بندی‌شده استفاده کرد؛ Suspend روی کل اشتراک و مجوز اپراتور تکیه دارد، درحالی‌که expiry یک Lease ممکن است در سطح Grant رخ دهد و به reconciliation گزارش‌های دیررس وابسته است.

## 3. ماشین حالت پیشنهادی برای طراحی بعدی

پیشنهاد طراحی (نه رفتار موجود):

- `active + held`: Lease معتبر و رزرو آن در Subscription نگهداری می‌شود.
- `active + held` پس از expires_at: به‌تنهایی هیچ اثر خودکاری ندارد تا سیاست grace/reconciliation و مرجع ساعت تصویب شود.
- `expired + released`: فقط پس از transition قطعی، ثبت رویداد expiry، و آزادسازی اتمیک رزرو.
- گزارش دیررس پس از release: هویت تاریخی Lease/Assignment/Worker/Session بررسی شود؛ رزرو تغییر نکند؛ اثر مصرف طبق سقف و سیاست overage مصوب اعمال یا quarantine شود.
- `uncertain + held`: هیچ آزادسازی خودکار انجام نشود.

Transition expiry باید با settlement رقابت‌پذیر و idempotent باشد: تنها یکی از عملیات می‌تواند رزرو را از held به released ببرد؛ عملیات بعدی باید وضعیت قبلی را ببیند و از کاهش دوباره reserved_bytes جلوگیری کند.

## 4. تست‌های پذیرش لازم

1. Lease پیش از expires_at active باقی بماند.
2. expiry بعد از grace مصوب دقیقاً یک‌بار رزرو را آزاد کند.
3. اجرای تکراری expiry هیچ اثر حسابداری اضافه نداشته باشد.
4. settlement قبل از expiry، expiry را بی‌اثر کند.
5. expiry قبل از late settlement، رزرو را دوباره کم نکند.
6. race میان settlement و expiry فقط یک release ایجاد کند و used_bytes فقط یک‌بار به‌روزرسانی شود.
7. uncertain مانع expiry خودکار تا reconciliation یا سیاست نهایی شود.
8. گزارش دیررس با هویت Assignment/Worker قدیمی به Lease درست وصل شود.
9. Subscription exhausted/expired مانع صدور Grant جدید شود.
10. شکست هر statement، کل تغییر وضعیت و اثر حسابداری را rollback کند.
11. retry پس از commit و شکست پاسخ/ACK اثر حسابداری تکراری نسازد.

## 5. تصمیمات محصولی که هنوز باز هستند

برای پیاده‌سازی، دو تصمیم باید صریحاً تأیید شوند:

1. **مهلت گزارش دیررس:** آیا expiry دقیقاً در `expires_at` اثر کند، یا پس از یک grace/reconciliation window؟ مقدار و مبنای آن باید مشخص باشد.
2. **مصرف بیشتر از سقف اشتراک:** آیا overage به‌عنوان بدهی قابل ثبت است یا تا تصمیم مالی فقط quarantine شود؟ تا تصویب مدل بدهی، طرح امن فعلی quarantine بدون اثر حسابداری است.

پیشنهاد فنی: برای شروع، گزارش دیررس پس از expiry تا پایان grace window پذیرفته شود؛ پس از آن بدون تصمیم جداگانه overage، فقط quarantine شود. این پیشنهاد هنوز تصمیم مصوب کاربر نیست.

## 6. مرز اجرا

- این فایل فقط گزارش ممیزی و طراحی است.
- هیچ Migration، Trigger، سرویس یا تستی تغییر نکرده است.
- هیچ منبع Cloudflare ایجاد/تغییر/حذف نشده است.
- هیچ Deploy یا remote Wrangler اجرا نشده است.
- Deploy Guard فعال می‌ماند.
