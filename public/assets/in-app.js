// Pages opened inside the mobile app add ?app=1 to the URL. In that mode the page
// drops website-only chrome (brand link, footer links) because the app draws its
// own top bar, and links between the legal pages keep the flag.
(function () {
  var params = new URLSearchParams(location.search);
  if (!params.has('app')) return;
  document.documentElement.classList.add('in-app');
  document.addEventListener('DOMContentLoaded', function () {
    document.querySelectorAll('a[href^="/"]').forEach(function (a) {
      var url = new URL(a.getAttribute('href'), location.origin);
      url.searchParams.set('app', '1');
      a.setAttribute('href', url.pathname + url.search + url.hash);
    });
  });
})();
