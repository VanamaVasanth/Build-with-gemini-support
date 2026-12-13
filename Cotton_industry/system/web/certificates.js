import { api, badge, can, clear, confirmDialog, emptyState, fmtDate, formDialog, h, pageHead, table, toast, visibilityBadge } from './lib.js';

const FILE_LABEL = { 'application/pdf': 'PDF', 'image/png': 'PNG image', 'image/jpeg': 'JPEG image' };

function readBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error('The file could not be read.'));
    reader.readAsDataURL(file);
  });
}

const fmtSize = (bytes) => (bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

function detailFields(cert, isAdmin) {
  return [
    { name: 'title', label: 'Certificate name', value: cert?.title, required: true, maxlength: 120, hint: 'For example: Organic cotton certificate.' },
    { name: 'issuer', label: 'Issued by', value: cert?.issuer, required: true, maxlength: 120, hint: 'The certification body.' },
    { name: 'certificate_number', label: 'Certificate number', value: cert?.certificate_number, maxlength: 80 },
    { name: 'valid_until', label: 'Valid until', type: 'date', value: cert?.valid_until ?? '', hint: 'Leave empty if it does not expire. After this date, applications without an API key stop receiving it.' },
    {
      name: 'visibility',
      label: 'Who can request this certificate?',
      type: 'radio',
      value: cert?.visibility ?? 'private',
      options: [
        { value: 'private', label: 'Private', hint: 'Only applications with an API key.' },
        { value: 'public', label: 'Public', hint: isAdmin ? 'Any application can request it, no key needed.' : 'Only an admin can make a certificate public.', disabled: !isAdmin },
      ],
    },
  ];
}

export const certificatesPage = {
  async render(view) {
    const canWrite = can('staff');
    const isAdmin = can('admin');
    const results = h('div', { class: 'results' });

    function upload() {
      formDialog({
        title: 'Upload a certificate',
        submitLabel: 'Upload',
        fields: [
          ...detailFields(null, isAdmin),
          { name: 'file', label: 'Certificate file', type: 'file', accept: '.pdf,.png,.jpg,.jpeg,application/pdf,image/png,image/jpeg', required: true, hint: 'PDF, PNG or JPEG, up to 5 MB. You cannot replace the file later; upload a new certificate instead.' },
        ],
        rename: { file_base64: 'file' },
        onSubmit: async (v) => {
          const { file, ...rest } = v;
          // A missing or oversized file is still sent (empty), so the server reports it together with
          // any other problem and the person sees everything to fix in one go.
          let fileProblem = '';
          let file_base64 = '';
          if (!file) fileProblem = 'Choose a PDF, PNG or JPEG file.';
          else if (file.size > 5 * 1024 * 1024) fileProblem = 'The file is larger than 5 MB.';
          else file_base64 = await readBase64(file);
          try {
            await api('/api/certificates', { method: 'POST', body: { ...rest, file_base64 } });
          } catch (err) {
            if (fileProblem && err.status === 422) err.fields = { ...err.fields, file_base64: fileProblem };
            throw err;
          }
          toast('Certificate uploaded.');
          load();
        },
      });
    }

    function edit(cert) {
      formDialog({
        title: `Edit ${cert.title}`,
        submitLabel: 'Save changes',
        intro: 'To change the document itself, delete this certificate and upload a new one.',
        fields: detailFields(cert, isAdmin),
        onSubmit: async (v) => {
          await api(`/api/certificates/${cert.id}`, { method: 'PUT', body: v });
          toast('Certificate saved.');
          load();
        },
      });
    }

    async function remove(cert) {
      const ok = await confirmDialog({
        title: 'Delete this certificate?',
        message: `"${cert.title}" will be deleted for good.${cert.visibility === 'public' ? ' It is public, so applications will stop receiving it immediately.' : ''}`,
        confirmLabel: 'Delete certificate',
        danger: true,
      });
      if (!ok) return;
      await api(`/api/certificates/${cert.id}`, { method: 'DELETE' });
      toast('Certificate deleted.');
      load();
    }

    view.append(
      pageHead('Certificates', canWrite ? h('button', { type: 'button', class: 'btn', onclick: upload }, 'Upload certificate') : null),
      h(
        'div',
        { class: 'panel panel-info' },
        h('p', null, 'Other applications can request these certificates through the MCP server (see ', h('a', { href: '#/keys' }, 'API keys'), ' for admins).'),
        h('p', null, h('strong', null, 'Public'), ' certificates can be requested by any application. ', h('strong', null, 'Private'), ' ones only by applications with an API key. Expired certificates are never given to applications without a key.'),
      ),
      results,
    );

    async function load() {
      const { certificates } = await api('/api/certificates');
      clear(results).append(
        certificates.length
          ? table(
              ['Certificate', 'Number', 'Valid until', 'Who can request', 'File', ''],
              certificates.map((c) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('strong', null, c.title), h('span', { class: 'sub' }, c.issuer)),
                  h('td', null, c.certificate_number || '–'),
                  h('td', null, c.valid_until ? c.valid_until : 'No expiry date', c.expired ? h('span', { class: 'sub' }, badge('Expired', 'out')) : null),
                  h('td', null, visibilityBadge(c.visibility)),
                  h('td', null, FILE_LABEL[c.file_type] ?? c.file_type, h('span', { class: 'sub' }, fmtSize(c.size_bytes))),
                  h(
                    'td',
                    { class: 'actions' },
                    h('a', { class: 'btn btn-small btn-secondary', href: `/api/certificates/${c.id}/file`, download: '' }, 'Download'),
                    ' ',
                    canWrite && (isAdmin || c.visibility !== 'public') ? h('button', { type: 'button', class: 'btn btn-small btn-secondary', onclick: () => edit(c) }, 'Edit') : null,
                    ' ',
                    isAdmin ? h('button', { type: 'button', class: 'btn btn-small btn-secondary', onclick: () => remove(c) }, 'Delete') : null,
                  ),
                ),
              ),
            )
          : emptyState(canWrite ? 'No certificates yet. Upload the first one.' : 'No certificates have been uploaded yet.'),
      );
    }
    await load();
  },
};
