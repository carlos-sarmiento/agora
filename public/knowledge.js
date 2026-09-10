(() => {
  const dialog = document.querySelector('#organize-dialog');
  const form = document.querySelector('#organize-form');
  if (!dialog || !form) return;
  let operation = {};
  function open(args, project, folder, name) {
    operation = args;
    form.elements.project.value = project || '';
    form.elements.folder.value = folder || '';
    form.elements.name.value = name || '';
    document.querySelector('#document-name-label').hidden =
      args.action !== 'move_document';
    document.querySelector('#organize-error').textContent = '';
    dialog.showModal();
  }
  document
    .querySelectorAll('[data-document-move]')
    .forEach((button) =>
      button.addEventListener('click', () =>
        open(
          { action: 'move_document', id: button.dataset.documentMove },
          button.dataset.project,
          button.dataset.folder,
          button.dataset.name,
        ),
      ),
    );
  document.querySelectorAll('[data-folder-move]').forEach((button) =>
    button.addEventListener('click', () =>
      open(
        {
          action: 'move_folder',
          source_project: button.dataset.project,
          source_folder: button.dataset.folderMove,
        },
        button.dataset.project,
        button.dataset.folderMove,
      ),
    ),
  );
  document
    .querySelector('#create-folder')
    ?.addEventListener('click', () =>
      open(
        { action: 'create_folder' },
        new URLSearchParams(location.search).get('project'),
        '',
      ),
    );
  document
    .querySelector('#cancel-organize')
    .addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button:not([type])');
    button.disabled = true;
    try {
      const payload = {
        ...operation,
        project: form.elements.project.value,
        folder: form.elements.folder.value,
      };
      if (operation.action === 'move_document')
        payload.name = form.elements.name.value;
      const response = await fetch('/api/organization', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      if (!response.ok)
        throw new Error((await response.json()).error || 'Could not save');
      location.reload();
    } catch (error) {
      document.querySelector('#organize-error').textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
})();
