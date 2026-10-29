import { beforeEach, describe, expect, it, vi } from "vitest";
const mocks=vi.hoisted(()=>({session:vi.fn(),origin:vi.fn(),start:vi.fn(),get:vi.fn(),cancel:vi.fn(),worker:vi.fn()}));
vi.mock("@/server/auth/session",()=>({getSession:mocks.session}));
vi.mock("@/server/http/request-origin",()=>({assertSessionMutationOrigin:mocks.origin}));
vi.mock("./tool-operation-service",()=>({startToolOperation:mocks.start,getToolOperation:mocks.get,cancelToolOperation:mocks.cancel}));
vi.mock("@/server/media-operations/media-operation-worker",()=>({startMediaOperationWorker:mocks.worker}));
import { toolOperationHttp } from "./tool-operation-http";
import { EditingToolError } from "./provider-registry";
const ids={graphId:"graph",nodeId:"source",operationId:"execution"};
describe("editing tool execution HTTP",()=>{
 beforeEach(()=>{vi.clearAllMocks();mocks.session.mockResolvedValue({isLoggedIn:true,adminEmail:"owner@example.com"});mocks.origin.mockReturnValue(null);});
 it("only observes an existing execution on GET",async()=>{
  mocks.get.mockResolvedValue({id:"execution",status:"processing"});
  const response=await toolOperationHttp(new Request("https://app.example/tools/execution"),ids);
  expect(response.status).toBe(200);expect(mocks.get).toHaveBeenCalledWith("owner@example.com","graph","source","execution");
  expect(mocks.start).not.toHaveBeenCalled();expect(mocks.worker).not.toHaveBeenCalled();
 });
 it("blocks unauthenticated and cross-origin starts before service access",async()=>{
  mocks.session.mockResolvedValueOnce({isLoggedIn:false});
  expect((await toolOperationHttp(new Request("https://app.example/tools",{method:"POST",body:"{}"}),ids)).status).toBe(401);
  mocks.origin.mockReturnValue(new Response(null,{status:403}));
  expect((await toolOperationHttp(new Request("https://app.example/tools",{method:"POST",body:"{}"}),ids)).status).toBe(403);
  expect(mocks.start).not.toHaveBeenCalled();
 });
 it("returns safe source conflicts without a second submission",async()=>{
  mocks.start.mockRejectedValue(new EditingToolError("TOOL_SOURCE_CHANGED",409));
  const response=await toolOperationHttp(new Request("https://app.example/tools",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),ids);
  expect(response.status).toBe(409);expect(await response.json()).toEqual({message:"TOOL_SOURCE_CHANGED"});expect(mocks.worker).not.toHaveBeenCalled();
 });
 it("wakes cancellation recovery only after an authenticated cancellation",async()=>{
  mocks.cancel.mockResolvedValue({id:"execution",status:"cancelled"});
  expect((await toolOperationHttp(new Request("https://app.example/tools/execution",{method:"DELETE"}),ids)).status).toBe(200);
  expect(mocks.worker).toHaveBeenCalledTimes(1);expect(mocks.start).not.toHaveBeenCalled();
 });
});
