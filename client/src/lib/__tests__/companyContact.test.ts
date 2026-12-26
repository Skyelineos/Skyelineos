import {
  companyContactFromDoc,
  companyContactPayload,
  validateCompanyContact,
} from '../companyContact';

describe('companyContact', () => {
  it('maps doc incl legacy aliases, empty when missing', () => {
    expect(companyContactFromDoc(undefined)).toEqual({ gcName: '', gcPhone: '', gcEmail: '' });
    expect(companyContactFromDoc({ gcName: 'Skyeline', companyPhone: '385-1', companyEmail: 'a@b.co' }))
      .toEqual({ gcName: 'Skyeline', gcPhone: '385-1', gcEmail: 'a@b.co' });
    expect(companyContactFromDoc({ gcPhone: '1', companyPhone: '2' }).gcPhone).toBe('1');
  });

  it('validates name requirement, phone digits, email', () => {
    expect(validateCompanyContact({ gcName: '', gcPhone: '', gcEmail: '' })).toEqual([]);
    expect(validateCompanyContact({ gcName: '', gcPhone: '3853444340', gcEmail: '' }).length).toBe(1);
    expect(validateCompanyContact({ gcName: 'S', gcPhone: '12', gcEmail: '' }).length).toBe(1);
    expect(validateCompanyContact({ gcName: 'S', gcPhone: 'call-me', gcEmail: '' }).length).toBeGreaterThan(0);
    expect(validateCompanyContact({ gcName: 'S', gcPhone: '', gcEmail: 'nope' }).length).toBe(1);
    expect(validateCompanyContact({ gcName: 'Skyeline Homes', gcPhone: '(385) 344-4340', gcEmail: 'a@b.co' }))
      .toEqual([]);
  });

  it('payload trims, nulls cleared fields, syncs aliases', () => {
    expect(companyContactPayload({ gcName: ' Skyeline ', gcPhone: '', gcEmail: ' a@b.co ' }))
      .toEqual({
        gcName: 'Skyeline', gcPhone: null, gcEmail: 'a@b.co',
        companyPhone: null, companyEmail: 'a@b.co',
      });
  });
});
