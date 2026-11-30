// Click-to-enlarge for screenshots. A link with the class "lightbox" around an
// image opens that image in a dialog filling the browser window, instead of
// navigating to the file. Esc, a click anywhere or the close button shuts it.
// Without JavaScript, or with a modifier key held, the link opens the image on
// its own as usual.
(function () {
  if (typeof HTMLDialogElement !== 'function' || !('showModal' in HTMLDialogElement.prototype)) return;

  var dialog = null;

  function getDialog() {
    if (dialog) return dialog;
    dialog = document.createElement('dialog');
    dialog.className = 'lightbox-dialog';
    // Short on purpose: the image inside carries the description.
    dialog.setAttribute('aria-label', 'Enlarged image');

    var close = document.createElement('button');
    close.type = 'button';
    close.className = 'lightbox-dialog__close';
    close.setAttribute('aria-label', 'Close');
    close.textContent = '×';

    var image = document.createElement('img');
    image.className = 'lightbox-dialog__image';

    dialog.append(close, image);
    // A click on the image, the backdrop or the button all close it.
    dialog.addEventListener('click', function () {
      dialog.close();
    });
    document.body.appendChild(dialog);
    return dialog;
  }

  // Tell assistive technology these links open a dialog, now that they will.
  document.querySelectorAll('a.lightbox').forEach(function (link) {
    link.setAttribute('aria-haspopup', 'dialog');
  });

  document.addEventListener('click', function (event) {
    var link = event.target.closest && event.target.closest('a.lightbox');
    if (!link || event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;

    event.preventDefault();
    var box = getDialog();
    var thumbnail = link.querySelector('img');
    var image = box.querySelector('img');
    image.src = link.href;
    image.alt = thumbnail ? thumbnail.alt : '';
    box.showModal();
    box.scrollLeft = 0;
  });
})();
