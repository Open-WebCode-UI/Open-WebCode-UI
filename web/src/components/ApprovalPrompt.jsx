import { useState } from 'react';
import { Alert, Box, Button, Stack, TextField, Typography } from '@mui/material';
import { approvals, useApprovals } from '../approvalStore.js';

// "The agent wants to run <command>": nothing runs until the user presses Allow. The optional sidecar message goes to the agent with either answer.
export default function ApprovalPrompt({ dense }) {
  const queue = useApprovals();
  const [message, setMessage] = useState('');
  const a = queue[0];
  if (!a) return null;
  const answer = (value) => { approvals.answer(a.id, value, message); setMessage(''); };
  return (
    <Alert severity="warning" role="alertdialog" aria-label="Command approval" data-testid="approval" sx={{ alignItems: 'center', '& .MuiAlert-message': { flexGrow: 1, minWidth: 0 }, ...(dense ? { py: 0, borderRadius: 0 } : {}) }}>
      <Typography variant="body2">{a.agent ? `Subagent “${a.agent}”` : 'The agent'} wants to {a.kind === 'file change' ? 'change a file' : String(a.command).startsWith('MCP tool ') ? 'use this MCP tool' : 'run this command'}{queue.length > 1 ? ` (+${queue.length - 1} more waiting)` : ''}:</Typography>
      <Box component="pre" sx={{ m: 0, mt: 0.5, fontFamily: 'monospace', fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all', maxHeight: 120, overflow: 'auto' }}>{a.command}</Box>
      {a.provenance?.length > 0 && (
        <Typography variant="caption" component="p" sx={{ mt: 0.5 }} data-testid="approval-provenance">
          {`Read earlier in this turn: ${a.provenance.join(', ')}.${a.provenance.some((s) => /^(web_search|spawn_agent|mcp__)/.test(s)) ? ' Output from the web or another tool may have steered this action; check it.' : ''}`}
        </Typography>
      )}
      {a.review && (
        <Typography variant="caption" component="p" sx={{ mt: 0.5 }} data-testid="approval-review">
          {a.review.error
            ? `Auto review could not decide (${a.review.error}), so it needs your decision.`
            : `Auto review: risk ${a.review.score}/100. ${a.review.reason || ''}`}
        </Typography>
      )}
      <TextField size="small" fullWidth margin="dense" placeholder="Add a message for the agent (optional)" slotProps={{ htmlInput: { maxLength: 1000, 'aria-label': 'Message to the agent' } }} value={message} onChange={(e) => setMessage(e.target.value)} />
      <Stack direction="row" spacing={1} sx={{ mb: 0.5 }}><Button size="small" color="inherit" variant="outlined" onClick={() => answer(true)}>Allow</Button><Button size="small" color="inherit" onClick={() => answer(false)}>Deny</Button></Stack>
    </Alert>
  );
}
