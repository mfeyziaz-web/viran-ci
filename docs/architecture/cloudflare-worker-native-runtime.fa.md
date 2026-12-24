# معماری Runtime بومی Cloudflare Worker در VIRAN

**وضعیت:** طراحی فنی و هسته Parser اولیه؛ اتصال شبکه، Provisioning، تولید Credential و Production هنوز غیرفعال‌اند.

## تصمیم فاز نخست

پروفایل آزمایشی محدود به **VLESS روی WebSocket امن (WSS) با خروجی TCP** است.

- ورودی عمومی از HTTP Upgrade به WebSocket استفاده می‌کند؛ در این مسیر به Spectrum و inbound TCP beta وابسته نیستیم.
- Worker پس از احراز هویت VLESS می‌تواند با API رسمی `connect()` یک TCP socket خروجی به مقصد ایجاد کند.
- UDP، WireGuard، VLESS Mux، Reverse و Addons در این پروفایل پشتیبانی نمی‌شوند.
- این تصمیم به معنی تأیید عملکرد عملیاتی، پینگ مناسب یا دسترسی از همه شبکه‌ها نیست؛ فقط مسیر فنی قابل آزمایش را مشخص می‌کند.

## شواهد پلتفرم

- Cloudflare مستند کرده که Workers می‌توانند با `WebSocketPair` اتصال WebSocket را بپذیرند و داده باینری ردوبدل کنند: https://developers.cloudflare.com/workers/runtime-apis/websockets/
- API خروجی TCP با `connect()` و Streamهای خواندن/نوشتن در دسترس است: https://developers.cloudflare.com/workers/runtime-apis/tcp-sockets/
- inbound TCP مستقیم به Worker از مسیر `connect()` جداست و فعلاً Public Beta با Spectrum origin است؛ طراحی فعلی به آن وابسته نیست: https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/
- خروجی TCP به Cloudflare IP range، localhost و private network مجاز نیست. مقصد باید عمومی باشد و خطای اتصال باید fail closed بماند.
- محدودیت‌های مستند فعلی شامل ۶ اتصال خروجی هم‌زمان در هر درخواست و ۱۲۸ MiB حافظه هر isolate است. Workers Paid سقف CPU هر درخواست را تا ۵ دقیقه قابل تنظیم اعلام می‌کند؛ زمان انتظار شبکه CPU محسوب نمی‌شود: https://developers.cloudflare.com/workers/platform/limits/
- WebSocketهای فعال ممکن است هنگام به‌روزرسانی Runtime یا خاتمه isolate قطع شوند؛ کلاینت باید reconnect کند. هیچ session نباید به حافظه یک isolate به‌عنوان state پایدار وابسته باشد.

## Parser اولیه

فایل `src/providers/worker-native/vless.ts` فقط هدر اولیه VLESS را parse می‌کند:
- نسخه صفر و UUID شانزده‌بایتی
- بدون Addons در MVP
- فقط فرمان TCP
- IPv4، IPv6 و Domain
- اعتبارسنجی پورت، طول و نام میزبان
- حفظ payload اولیه پس از هدر
- تشخیص header ناقص برای تجمیع چند WebSocket message
- مقایسه UUID با پیمایش ثابت ۱۶ بایت

این Parser به‌تنهایی مجوز اتصال نمی‌دهد. Caller آینده باید پیش از Dial کردن، اشتراک، assignment، lease، expiry، وضعیت Worker، allow/deny destination و quota را اعتبارسنجی کند.

## گیت‌های امنیتی پیش از اتصال واقعی

1. **Credential isolation:** UUID مستقل برای هر اشتراک/کاربر و قابلیت revoke؛ هیچ کلید مشترک بین تمام مشتریان.
2. **Destination policy:** جلوگیری از SSRF، localhost، private/link-local/multicast/reserved IP، پورت‌های ممنوع و DNS rebinding. اتکا به محدودیت پلتفرم به‌تنهایی کافی نیست.
3. **Quota concurrency:** چند اتصال هم‌زمان یک اشتراک نباید از سقف حجم عبور کنند. شمارنده حافظه‌ای یا Map محلی معیار حسابداری نیست.
4. **Durable usage:** قطع ناگهانی یا restart نباید مصرف ثبت‌نشده باقی بگذارد. گزارش دوره‌ای باید دارای batch/sequence پایدار، idempotency و reconciliation باشد.
5. **Hard expiry/revoke:** تغییر وضعیت در D1 بدون قطع واقعی socket یا جلوگیری از اتصال جدید، enforcement محسوب نمی‌شود.
6. **Backpressure and close:** انتقال دوطرفه باید stream-based باشد؛ buffer نامحدود، promise رهاشده و اتکا به پایان تمیز WebSocket ممنوع است.
7. **Connection lifecycle:** reconnect کلاینت، قطع runtime update، socket timeout و خطای upstream باید تست شوند.

## نکته حیاتی حسابداری

قرارداد فعلی Usage Ingestion فقط گزارش امضاشده را ثبت می‌کند. هنوز سازوکار durable برای سهمیه‌گیری اتمیک میان چند اتصال هم‌زمان و ذخیره مصرف در حین انتقال داده وجود ندارد. بنابراین قابلیت‌های `supportsPerSubscriptionQuota`، `supportsExpiryEnforcement` و `durableAcrossRuntimeRestart` برای Provider واقعی نباید تا زمان پیاده‌سازی و تست end-to-end اعلام شوند.

پیشنهاد طراحی قبل از bridge واقعی: ارزیابی Durable Object به‌عنوان مرجع اتمیک quota/session و ذخیره usage journal، همراه با آزمون بار و هزینه. انتخاب آن هنوز قطعی نیست و باید با محدودیت‌های اتصال TCP و هزینه Duration مقایسه شود.

## وضعیت

- Parser: کد و تست محلی/CI.
- WebSocket-to-TCP bridge: ساخته نشده.
- Durable quota/session accounting: طراحی نشده و blocker است.
- Credential provisioning و revoke واقعی: ساخته نشده.
- Worker واقعی، کانفیگ مشتری و تست شبکه عمومی: انجام نشده.
- WireGuard و UDP: خارج از این فاز.
