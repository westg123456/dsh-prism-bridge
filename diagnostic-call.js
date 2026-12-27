// Fixed diagnostic fixtures use the same selected executor as DSH agent tool calls.
// Batch dispatch uses selectExecutor in 0.2.2 and selectRoot in 0.3.
export async function executeDiagnostic(ctx,input) {
  const tools = ctx.tools
  if (typeof tools.selectExecutor !== 'function' && typeof tools.selectRoot !== 'function') {
    return tools.execute(input)
  }
  const block={type:'tool-call',id:input.callId,name:input.name,arguments:JSON.stringify(input.arguments)}
  const batch=await tools.execute({calls:[block],signal:input.signal})
  if(batch.results?.length!==1 || batch.results[0].callId!==block.id)throw new Error('DSH returned an uncorrelated diagnostic result for '+block.name)
  return batch.results[0].result
}
